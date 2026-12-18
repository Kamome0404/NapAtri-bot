# SPDX-License-Identifier: AGPL-3.0-or-later
"""AstrBot SDK wait hooks for a proved batch, without plugin-specific routing."""
from __future__ import annotations

import asyncio
import secrets
import time
from collections import Counter, OrderedDict
from contextlib import nullcontext
from dataclasses import dataclass, field

from aiohttp import web
from astrbot.core.platform.astr_message_event import event_context
from astrbot.core.provider.entities import LLMResponse, ProviderRequest
from astrbot.core.star.star import star_map
from astrbot.core.star.star_handler import EventType, star_handlers_registry
from astrbot.core.utils.plugin_scope import plugin_scope

from native_hook_registry import current_hook, registered_hooks, waiting_instances
from native_ingress import SELECTION, WAIT, entry_handlers, no_send
from native_model_response import token_usage
from plain_request_hooks import NONCE, RICH_WAIT_MEDIA, additions, event_identity, request_copy, valid_text

PROTOCOL = "napatri-plain-wait-v1"
SDK_WAITER_PROTOCOL = "napatri-sdk-session-waiter-v1"
ATTACHMENT_FOLLOW_PROTOCOL = "napatri-sdk-text-wait-attachment-v1"
REQUEST = EventType.OnLLMRequestEvent
RESPONSE = EventType.OnLLMResponseEvent


def wait_text(raw, kind, account):
    """Only literal current text and at most one physical @ of this bot."""
    if not isinstance(raw, dict) or raw.get("message_type") != kind:
        return None
    parts = raw.get("message")
    if not isinstance(parts, list) or not 1 <= len(parts) <= 8:
        return None
    rows, mentioned = [], False
    for part in parts:
        if not isinstance(part, dict) or not isinstance(part.get("data"), dict):
            return None
        shape, value = part.get("type"), part["data"]
        if shape == "text" and valid_text(value.get("text"), 12000):
            rows.append(value["text"])
        elif shape == "at" and kind == "group" and not mentioned and str(value.get("qq")) == account:
            mentioned = True
        else:
            return None
    text = "".join(rows)
    return text if valid_text(text, 12000) and text.strip() and not text.lstrip().startswith(("/", "#")) else None


def validate_declared_sources(event, originals, last_id):
    """Check exposed aggregate provenance when present, regardless of its key.

    Generic wait-only SDK hooks are not required to expose an accumulator.
    If a native aggregator keeps one on the event, only the current proved
    batch can contribute; recycled earlier/ambient/media slots cannot.
    """
    values = event.get_extra()
    if not isinstance(values, dict):
        values = getattr(event, "_extras", {})
    for row in values.values():
        if not all(hasattr(row, k) for k in ("first_message", "last_message_id", "buffer", "earlier", "ambient")):
            continue
        if (getattr(row, "rescued", False) or row.earlier or row.ambient or getattr(row, "leader_images", None)
                or row.first_message != originals[0] or str(row.last_message_id) != str(last_id)):
            return False
        if (any(getattr(item, "images", None) for item in row.buffer)
                or Counter(tuple(item.lines) for item in row.buffer) != Counter(("- " + value,) for value in originals[1:])):
            return False
    return True


@dataclass
class LiveCohort:
    socket: object
    lease: str
    kind: str
    origin: str
    sender: str
    group: str
    task: asyncio.Task
    members: list
    scopes: list
    originals: list
    ids: list
    accepting: bool = True
    attachment_follow: bool = False
    attachment_offered: bool = False
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    def append(self, native, scope, text, mid):
        self.members.append(native)
        self.scopes.append(scope)
        self.originals.append(text)
        self.ids.append(mid)
        prior, self.changed = self.changed, asyncio.Event()
        prior.set()


@dataclass
class ResultTicket:
    socket: object
    lease: str
    origin: str
    anchor: str
    prompt: str
    handled: tuple
    responses: tuple
    timer: asyncio.TimerHandle


class NativeTextWindow:
    def __init__(self, runtime):
        self.runtime = runtime
        self.active = {}
        self.cohorts = {}
        self.canceled = OrderedDict()
        self.live_appended = self.live_rejected = self.live_canceled = 0
        self.sdk_waiter_deliveries = self.sdk_waiter_blocked = 0
        self.attachment_deliveries = 0
        self.seen = OrderedDict()
        self.results = {}
        self.started = self.completed = self.followups = self.overlays = 0
        self.responses = self.stopped = self.rejected = self.errors = 0
        self.callbacks = Counter()
        self.stop_reasons = Counter()

    @staticmethod
    def hooks(config, phase, instances=None):
        if phase is EventType.AdapterMessageEvent:
            return entry_handlers(config, instances=instances)
        return registered_hooks(star_handlers_registry, star_map, phase, config, instances=instances)

    def status(self):
        config = self.runtime.lifecycle.astrbot_config
        waiting = list(self.hooks(config, WAIT))
        owners = waiting_instances(waiting)
        phases = {"wait": waiting, "follow": list(self.hooks(config, EventType.AdapterMessageEvent, owners)),
                  "request": list(self.hooks(config, REQUEST, owners)), "response": list(self.hooks(config, RESPONSE, owners))}
        return {"protocol": PROTOCOL, "selection": SELECTION, "sourceProof": "admitted-batch", "sourceKinds": ["private", "group"],
                "followupProtocol": "napatri-wait-followup-v1", "sessionWaiterProtocol": SDK_WAITER_PROTOCOL,
                "attachmentFollowProtocol":ATTACHMENT_FOLLOW_PROTOCOL,"attachmentDeliveries":self.attachment_deliveries,
                "sdkWaiterDeliveries":self.sdk_waiter_deliveries,"sdkWaiterBlocked":self.sdk_waiter_blocked,
                "liveAppended": self.live_appended,
                "liveRejected": self.live_rejected, "liveCanceled": self.live_canceled, "openCohorts": len(self.cohorts),
                "handlers": sorted(key for key, rows in phases.items() if rows),
                "registrations": {key: sorted({p.name for _, p in rows}) for key, rows in phases.items()},
                "started": self.started, "completed": self.completed, "followups": self.followups,
                "overlays": self.overlays, "responseCallbacks": self.responses, "stopped": self.stopped,
                "preModelStops": dict(self.stop_reasons),
                "rejected": self.rejected, "errors": self.errors, "callbacksByPhase": dict(self.callbacks)}

    def drop_ticket(self, token):
        row = self.results.pop(token, None)
        if row:
            row.timer.cancel()
        return row

    def discard_socket(self, socket):
        for (owner, _, _), task in tuple(self.active.items()):
            if owner is socket and not task.cancelling():
                task.cancel()
        for token, row in tuple(self.results.items()):
            if row.socket is socket:
                self.drop_ticket(token)

    def matching_result(self, token, socket, lease, event, prompt):
        item = self.results.get(token) if isinstance(token, str) else None
        if (not item or item.socket is not socket or item.lease != lease or item.origin != event.unified_msg_origin
                or item.anchor != str(event.message_obj.message_id) or item.prompt.strip() != prompt.strip()):
            return None
        return item

    def handled_requests(self, token, socket, lease, event, prompt):
        item = self.matching_result(token, socket, lease, event, prompt)
        return item.handled if item else ()

    def take_for_response(self, token, socket, lease, event, prompt):
        item = self.matching_result(token, socket, lease, event, prompt)
        if item is None or not self.runtime.onebot.platform_is_ready(socket, lease):
            return {}
        self.drop_ticket(token)
        return {id(slot[0]): (slot, observed, identity) for slot, observed, identity in item.responses}

    async def call(self, slot, event, *args, claim_entry=False):
        metadata, owner, instance = slot
        if not current_hook(star_handlers_registry, star_map, metadata, owner, instance):
            return False
        with event_context(event), self.runtime.plain_request.message_scope(event) as config:
            live = self.hooks(config, metadata.event_type, {owner.plugin_id: instance})
            if not any(handler is metadata for handler, _ in live):
                return False
            with plugin_scope(owner.plugin_id):
                if not all(rule.filter(event, config) for rule in metadata.event_filters):
                    return False
                if claim_entry and not self.runtime.ingress.claim_adapter(self.runtime.onebot.lease, event, metadata):
                    return False
            invoked = await self.runtime.plain_request.invoke(slot, event, asyncio.get_running_loop().time() + (76 if metadata.event_type is WAIT else 2.0), *args)
        if invoked:
            self.callbacks[f"{metadata.event_type.name}:{owner.name}"] += 1
        return invoked

    def prune_canceled(self):
        now = time.monotonic()
        while self.canceled and next(iter(self.canceled.values())) <= now:
            self.canceled.popitem(last=False)

    async def cancel(self, req):
        body = await req.json()
        nonce, lease = (body.get("nonce"), body.get("lease")) if isinstance(body, dict) else (None, None)
        onebot = self.runtime.onebot
        if not isinstance(nonce, str) or not NONCE.fullmatch(nonce) or not onebot.platform_is_ready(onebot.socket, lease):
            return web.json_response({"ok": False}, status=409)
        key = onebot.socket, lease, nonce
        row = self.cohorts.get(key)
        if row is not None and row.accepting and not row.task.done():
            row.accepting = False
            row.changed.set()
            row.task.cancel()
            self.live_canceled += 1
        # The original HTTP request can be aborted while in initial retention
        # probes; a cancel that wins the race must keep that cohort from opening.
        self.prune_canceled()
        if len(self.canceled) < 128:
            self.canceled[key] = time.monotonic() + 12
            self.canceled.move_to_end(key)
        return web.json_response({"ok": True, "state": "closed"})

    async def append(self, req):
        body = await req.json()
        if not isinstance(body, dict):
            return web.json_response({"ok": False}, status=400)
        nonce, lease, position, native = (body.get(k) for k in ("nonce", "lease", "position", "member"))
        if (not isinstance(nonce, str) or not NONCE.fullmatch(nonce) or not isinstance(native, dict)
                or type(position) is not int or not 1 <= position < 8 or native.get("lease") != lease):
            return web.json_response({"ok": False}, status=400)
        onebot = self.runtime.onebot
        if not onebot.platform_is_ready(onebot.socket, lease):
            return web.json_response({"ok": False, "state": "expired"}, status=409)
        key = onebot.socket, lease, nonce
        row = self.cohorts.get(key)
        if not row:
            return web.json_response({"ok": False, "state": "closed"}, status=409)
        alive = lambda: self.cohorts.get(key) is row and row.accepting and not row.task.done() and onebot.platform_is_ready(row.socket, row.lease)
        async with row.lock:
            scope = native.get("waitScope")
            if (not alive() or row.attachment_offered or position != len(row.ids) or not isinstance(scope, str)
                    or not NONCE.fullmatch(scope) or scope in row.scopes):
                self.live_rejected += 1
                return web.json_response({"ok": False, "state": "position_or_scope"}, status=409)
            text = wait_text(native.get("packet"), row.kind, self.runtime.descriptor["account"])
            event = await onebot.plain_event(native, row.kind) if text is not None else None
            mid = str(event.message_obj.message_id) if event else ""
            if (not event or not alive() or event.unified_msg_origin != row.origin or event.get_sender_id() != row.sender
                    or event.get_group_id() != row.group or mid in row.ids or (row.lease, row.origin, mid) in self.seen
                    or not valid_text("\n".join([*row.originals, text]), 12000)
                    or not await self.runtime.ingress.retention_current(row.socket, row.lease, scope, waiting=True)
                    or not alive() or len(self.seen) >= 4096):
                self.live_rejected += 1
                return web.json_response({"ok": False, "state": "not_admitted"}, status=409)
            self.seen[(row.lease, row.origin, mid)] = (time.monotonic(), None)
            row.append(native, scope, text, mid)
            self.live_appended += 1
            return web.json_response({"ok": True, "id": mid, "position": position})

    async def attachment(self, req):
        body = await req.json()
        absent = lambda: web.json_response({"ok":False,"state":"not_available"},status=409)
        if not isinstance(body,dict) or set(body) != {"native","anchor","nonce"}:
            return web.json_response({"ok":False},status=400)
        native, anchor, nonce = (body[key] for key in ("native","anchor","nonce"))
        if (not isinstance(native,dict) or native.get("structured") is not True or not isinstance(anchor,str)
                or not isinstance(nonce,str) or not NONCE.fullmatch(nonce)):
            return web.json_response({"ok":False},status=400)
        onebot = self.runtime.onebot
        socket, lease = onebot.socket,native.get("lease")
        source, grant = native.get("readScope"),native.get("waiterScope")
        if not all(isinstance(value,str) and NONCE.fullmatch(value) for value in (lease,source,grant)):
            return web.json_response({"ok":False},status=400)
        key = socket,lease,nonce
        cohort = self.cohorts.get(key)
        area = getattr(self.runtime.plain_request,"media_continuations",None)
        if area is None or not cohort or not cohort.attachment_follow or anchor != cohort.ids[0]:
            return absent()
        live = lambda: (self.cohorts.get(key) is cohort and cohort.accepting and not cohort.task.done()
                        and not cohort.task.cancelling() and onebot.platform_is_ready(socket,lease))
        async with cohort.lock:
            if not live() or cohort.attachment_offered:
                return absent()
            event = await onebot.plain_event(native,cohort.kind,observing=True)
            if (event is None or event.unified_msg_origin != cohort.origin or event.get_sender_id() != cohort.sender
                    or event.get_group_id() != cohort.group or not RICH_WAIT_MEDIA.intersection(event.get_extra("napatri_inbound_components") or ())
                    or event.get_message_str().lstrip().startswith(("/","#"))):
                return absent()
            identity = event_identity(event)
            if str(identity[1]) in cohort.ids or not live():
                return absent()
            cohort.attachment_offered = True

        def current():
            return (live() and event_identity(event)==identity and onebot.event_read_scopes.get(event)==(lease,source))

        async def authorize():
            witness = [source,cohort.kind,str(identity[2]),str(identity[3]),str(identity[4] or ""),str(identity[1]),anchor,nonce]
            ingress = self.runtime.ingress
            return (current() and await ingress.retention_current(socket,lease,grant,waiter_delivery=witness) and current()
                    and ingress.copy_wait_attachment(source,socket,lease,event))

        outcome = await area.deliver(event,socket=socket,deadline=asyncio.get_running_loop().time()+1.9,current=current,
                                     lane="text",mixed=(anchor,nonce),authorize=authorize)
        if outcome != "delivered":
            return absent()
        self.attachment_deliveries += 1
        return web.json_response({"ok":True,"state":"followed"})

    async def prepare(self, req):
        body = await req.json()
        nonce, members = (body.get("nonce"), body.get("members")) if isinstance(body, dict) else (None, None)
        if (not isinstance(nonce, str) or not NONCE.fullmatch(nonce) or not isinstance(members, list)
                or not 1 <= len(members) <= 8 or not all(isinstance(row, dict) for row in members)):
            return web.json_response({"ok": False}, status=400)
        reply = lambda state, **fields: web.json_response({"ok": True, "nonce": nonce, "state": state, **fields})
        onebot = self.runtime.onebot
        socket, lease = onebot.socket, members[0].get("lease")
        preflight = lambda: onebot.platform_is_ready(socket, lease)
        if not preflight() or len(self.active) >= 16:
            return reply("unavailable")
        root = members[0].get("packet")
        kind = root.get("message_type") if isinstance(root, dict) else None
        if kind not in ("private", "group"):
            return reply("unavailable")
        account = self.runtime.descriptor["account"]
        scopes, originals, events = [], [], []

        async def project(native):
            event = await onebot.plain_event(native, kind)
            if event is not None:
                event.send = no_send
                event.set_extra("_napatri_non_dispatch_event", True)
            return event

        for native in members:
            scope, raw = native.get("waitScope"), native.get("packet")
            if not isinstance(scope, str) or not NONCE.fullmatch(scope) or native.get("lease") != lease:
                return reply("unavailable")
            text = wait_text(raw, kind, account)
            if text is None:
                return reply("unavailable")
            event = await project(native)
            if event is None:
                return reply("unavailable")
            scopes.append(scope)
            originals.append(text)
            events.append(event)
        leader = events[0]
        ids = [str(event.message_obj.message_id) for event in events]
        texts = [value.strip() for value in originals]
        origin = leader.unified_msg_origin
        if (len(set(ids)) != len(events) or len(set(scopes)) != len(events)
                or any(e.unified_msg_origin != origin or e.get_sender_id() != leader.get_sender_id()
                       or e.get_group_id() != leader.get_group_id() or e.get_message_type() != leader.get_message_type() for e in events)
                or not all(value and not value.startswith(("/", "#")) for value in texts)
                or not valid_text("\n".join(originals), 12000)):
            return reply("unavailable")
        with self.runtime.plain_request.message_scope(leader) as config:
            waiting = list(self.hooks(config, WAIT))
            instances = waiting_instances(waiting)
            following = self.runtime.plain_request.take_snapshot(self.hooks(config, EventType.AdapterMessageEvent, instances))
            requests = self.runtime.plain_request.take_snapshot(self.hooks(config, REQUEST, instances))
            response_hooks = self.runtime.plain_request.take_snapshot(self.hooks(config, RESPONSE, instances))
        if not waiting:
            return reply("unchanged")
        if not all(await asyncio.gather(*(self.runtime.ingress.retention_current(socket, lease, scope, waiting=True) for scope in scopes))):
            self.rejected += 1
            return reply("unavailable")
        if not preflight():
            return reply("unavailable")
        key = socket, lease, origin
        cohort_key = socket, lease, nonce
        self.prune_canceled()
        if cohort_key in self.canceled or cohort_key in self.cohorts:
            return reply("closed")
        stamp = time.monotonic()
        while self.seen and next(iter(self.seen.values()))[0] < stamp - 120:
            self.seen.popitem(last=False)
        if key in self.active or any((lease, origin, mid) in self.seen for mid in ids) or len(self.seen) + len(ids) > 4096 or len(self.active) >= 16:
            return reply("busy")
        for mid in ids:
            self.seen[(lease, origin, mid)] = (stamp, None)
        self.active[key] = asyncio.current_task()
        cohort = LiveCohort(socket, lease, kind, origin, leader.get_sender_id(), leader.get_group_id(),
                            self.active[key], members, scopes, originals, ids, accepting=body.get("liveFollowups") is True,
                             attachment_follow=body.get("sdkSessionWaiter") is True and body.get("attachmentFollow") is True)
        if cohort.accepting:
            self.cohorts[cohort_key] = cohort
        self.started += 1
        collected = []
        area = getattr(self.runtime.plain_request,"media_continuations",None) if body.get("sdkSessionWaiter") is True else None
        loop = asyncio.get_running_loop()

        async def waiter_permission(native,event):
            read_scope, scope = native.get("readScope"), native.get("waiterScope")
            if (not isinstance(read_scope,str) or not NONCE.fullmatch(read_scope)
                    or not isinstance(scope,str) or not NONCE.fullmatch(scope) or not preflight()):
                return False
            witness = [read_scope,kind,str(event.get_self_id()),str(event.get_sender_id()),
                       str(event.get_group_id() or ""),str(event.message_obj.message_id)]
            return await self.runtime.ingress.retention_current(socket,lease,scope,waiter_delivery=witness)

        requested_model = self.runtime.descriptor["model"]
        try:
            async with asyncio.timeout(78):
                for owner_id in instances:
                    if not preflight():
                        return reply("unavailable")
                    # Each owner sees the same original ordered batch; one
                    # owner's stop or extras cannot become another's input.
                    scoped = [await project(native) for native in members]
                    if any(event is None for event in scoped):
                        return reply("unavailable")
                    event = scoped[0]
                    identity = event_identity(event)
                    owner_wait = [(h, p, p.star_cls) for h, p in waiting if p.plugin_id == owner_id and p.star_cls is instances[owner_id]]
                    owner_entry = [slot for slot in following if slot[1].plugin_id == owner_id]
                    for slot in owner_entry:
                        await self.call(slot, event, claim_entry=True)
                        if event.is_stopped():
                            break

                    entry_stopped = event.is_stopped()

                    def waiter_current(slot):
                        if not preflight() or event_identity(event) != identity or not self.runtime.plain_request.is_current(*slot):
                            return False
                        handler,owner,instance=slot
                        current_config=self.runtime.lifecycle.astrbot_config_mgr.get_conf(origin)
                        return any(h is handler and p is owner for h,p in self.hooks(current_config,WAIT,{owner.plugin_id:instance}))

                    async def run_wait():
                        ran = False
                        for slot in owner_wait:
                            if event.is_stopped() or not preflight():
                                break
                            window=area.open(event,socket=socket,owner=owner_id,deadline=loop.time()+76,
                                current=lambda slot=slot:waiter_current(slot),lane="text",
                                mixed_window=nonce if cohort.attachment_follow else None) if area is not None else nullcontext()
                            with window:
                                ran |= await self.call(slot, event)
                        return ran

                    owner_folded = set()
                    initial_count = len(scoped)
                    task = asyncio.create_task(run_wait(), name="napatri_sdk_wait")
                    cursor = 1
                    try:
                        await asyncio.sleep(0)
                        while True:
                            while cursor < len(members) and (not task.done() or cursor < initial_count):
                                if not preflight():
                                    return reply("unavailable")
                                follow = scoped[cursor] if cursor < initial_count else await project(members[cursor])
                                if follow is None:
                                    return reply("unavailable")
                                if area is not None and not task.done():
                                    native = members[cursor]
                                    observed = await area.deliver(follow,socket=socket,deadline=loop.time()+2.45,
                                        current=preflight,lane="text",task=task,
                                        authorize=lambda:waiter_permission(native,follow))
                                    if observed == "blocked":
                                        self.sdk_waiter_blocked += 1
                                        return reply("unavailable")
                                    if observed == "delivered":
                                        self.sdk_waiter_deliveries += 1
                                        owner_folded.add(cursor)
                                        cursor += 1
                                        continue
                                invoked = False
                                for slot in owner_entry:
                                    if follow.is_stopped():
                                        break
                                    invoked |= await self.call(slot, follow, claim_entry=True)
                                if not invoked and not task.done() and (kind == "group" or cursor >= initial_count):
                                    # The adapter callback may have already run
                                    # on ordinary ingress. A proved follow-up can
                                    # enter the SDK WAIT stage without replaying it.
                                    try:
                                        async with asyncio.timeout(1.5):
                                            for slot in owner_wait:
                                                if follow.is_stopped() or task.done() or not preflight():
                                                    break
                                                await self.call(slot, follow)
                                    except TimeoutError:
                                        pass
                                if follow.is_stopped() and not getattr(follow.get_result(), "chain", None):
                                    owner_folded.add(cursor)
                                cursor += 1
                            if task.done() or not cohort.accepting:
                                break
                            changed = asyncio.create_task(cohort.changed.wait())
                            try:
                                await asyncio.wait((task, changed), return_when=asyncio.FIRST_COMPLETED)
                            finally:
                                if not changed.done():
                                    changed.cancel()
                                await asyncio.gather(changed, return_exceptions=True)
                        ran = await task
                    finally:
                        if not task.done():
                            task.cancel()
                            await asyncio.gather(task, return_exceptions=True)
                    if cohort.attachment_offered:
                        # Attachment is waiter-only: its handler must not veto or
                        # attach a result to the original text model request.
                        self.completed += 1
                        return reply("unchanged")
                    owner_texts = [value.strip() for value in originals[:cursor]]
                    handled = []
                    if not preflight() or event_identity(event) != identity:
                        self.rejected += 1
                        return reply("unavailable")
                    if event.is_stopped() and not getattr(event.get_result(), "chain", None) and cursor == len(ids):
                        cohort.accepting = False
                        self.completed += 1
                        self.stopped += 1
                        phase = "entry" if entry_stopped else "wait"
                        owner_name = (owner_entry[0][1] if entry_stopped and owner_entry else owner_wait[0][1] if owner_wait else None)
                        self.stop_reasons[phase + ":" + (owner_name.name if owner_name is not None else "unavailable")] += 1
                        return reply("stopped", memberIds=list(ids), stopPhase=phase)
                    if not ran or event.is_stopped() or not validate_declared_sources(event, owner_texts, ids[cursor - 1]):
                        continue
                    original = owner_texts[0]
                    accepted = ProviderRequest(prompt=original, session_id=origin, model=requested_model)
                    for slot in requests:
                        if slot[1].plugin_id != owner_id or not preflight():
                            continue
                        candidate = request_copy(accepted)
                        if not await self.call(slot, event, candidate):
                            continue
                        handled.append(slot[0])
                        if event.is_stopped() and not getattr(event.get_result(), "chain", None):
                            if cursor != len(ids):
                                break
                            cohort.accepting = False
                            self.completed += 1
                            self.stopped += 1
                            self.stop_reasons["request:" + slot[1].name + ":" + slot[0].handler_name] += 1
                            return reply("stopped", memberIds=list(ids), stopPhase="request")
                        if candidate.model != requested_model or candidate.session_id != origin:
                            continue
                        output = candidate.prompt
                        if not valid_text(output, 24000) or not (output == original or output.startswith(original + "\n")):
                            continue
                        candidate.prompt = original
                        if additions(candidate, original) is not None:
                            candidate.prompt = output
                            accepted = candidate
                    tail = accepted.prompt[len(original):].strip()
                    accepted.prompt = original
                    patch = additions(accepted, original)
                    if patch is not None and tail:
                        patch["after"].append(tail)
                    hooks = [(slot, event, identity) for slot in response_hooks if slot[1].plugin_id == owner_id]
                    collected.append((cursor, patch, handled, hooks, owner_folded))
            cohort.accepting = False
            # Each owner's observation is evidence only for the membership it
            # actually saw; an owner that finished before a later append does
            # not get to amend or veto the now different original batch.
            gathered, responses, handled, folded = {"system": "", "before": [], "after": []}, [], [], set()
            for count, patch, request_slots, response_slots, followed in collected:
                if count != len(ids):
                    continue
                if patch is not None:
                    proposed = {"system": "\n\n".join(filter(None, (gathered["system"], patch["system"]))),
                                "before": gathered["before"] + patch["before"], "after": gathered["after"] + patch["after"]}
                    if (len(proposed["before"]) <= 32 and len(proposed["after"]) <= 32
                            and sum(len(t.encode("utf-8")) for t in [proposed["system"], *proposed["before"], *proposed["after"]]) <= 18000):
                        gathered = proposed
                responses.extend(response_slots)
                handled.extend(request_slots)
                folded.update(followed)
            self.completed += 1
            self.followups += len(folded)
            if not preflight() or (not any(gathered.values()) and not responses and not handled) or len(self.results) >= 128:
                return reply("unchanged")
            token = secrets.token_hex(16)
            self.results[token] = ResultTicket(socket, lease, origin, ids[-1], "\n".join(originals), tuple(handled), tuple(responses),
                                               asyncio.get_running_loop().call_later(35, self.drop_ticket, token))
            self.overlays += int(any(gathered.values()))
            return reply("ready", patch=gathered, ticket=token, members=len(ids), memberIds=list(ids), followups=len(folded))
        except asyncio.CancelledError:
            if cohort_key in self.canceled:
                return reply("closed")
            raise
        except Exception as error:
            self.errors += 1
            print("Native waiting phase:", type(error).__name__, flush=True)
            return reply("unavailable")
        finally:
            cohort.accepting = False
            self.cohorts.pop(cohort_key, None)
            self.active.pop(key, None)

    async def response(self, req):
        data = await req.json()
        token, text, lease = (data.get("ticket"), data.get("text"), data.get("lease")) if isinstance(data, dict) else (None, None, None)
        if not isinstance(token, str) or not NONCE.fullmatch(token) or not valid_text(text, 16000) or not text.strip():
            return web.json_response({"ok": False}, status=400)
        item = self.results.get(token)
        onebot = self.runtime.onebot
        if not item or lease != item.lease or not onebot.platform_is_ready(item.socket, item.lease):
            return web.json_response({"ok": False}, status=409)
        self.drop_ticket(token)
        try:
            async with asyncio.timeout(1.8):
                for slot, event, identity in item.responses:
                    if not onebot.platform_is_ready(item.socket, item.lease) or event_identity(event) != identity:
                        return web.json_response({"ok": False}, status=409)
                    resp = LLMResponse(role="assistant", completion_text=text, usage=token_usage(data.get("usage")))
                    if await self.call(slot, event, resp):
                        self.responses += 1
                        if event.is_stopped() or not str(resp.completion_text or "").strip():
                            return web.json_response({"ok": True, "stopped": True})
        except Exception as error:
            self.errors += 1
            print("Native waiting response:", type(error).__name__, flush=True)
            return web.json_response({"ok": False}, status=409)
        return web.json_response({"ok": True, "stopped": False})

    def routes(self):
        return [web.post("/runtime/plain-wait", self.prepare), web.post("/runtime/plain-wait-response", self.response),
                web.post("/runtime/plain-wait-append", self.append), web.post("/runtime/plain-wait-cancel", self.cancel),
                 web.post("/runtime/plain-wait-attachment", self.attachment)]
