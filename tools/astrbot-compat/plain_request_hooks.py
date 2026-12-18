# SPDX-License-Identifier: AGPL-3.0-or-later
"""AstrBot's registered text hooks on the existing admitted NapAtri reply lane.

Selection is by native phase, active registration, platform, and effective
AstrBot config. Every stage has a bounded projection. A callback is never a
new transport, Agent, or tool grant, and the parent owns all actual QQ sends.
"""
from __future__ import annotations

import asyncio
import inspect
import json
import re
import secrets
import time
from collections import Counter, OrderedDict
from contextlib import aclosing, contextmanager, nullcontext
from copy import deepcopy
from dataclasses import dataclass

from aiohttp import web
from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.core.agent.message import Message
from astrbot.core.agent.run_context import ContextWrapper
from astrbot.core.astr_agent_runtime.context import AstrAgentContext
from astrbot.core.config.runtime import MessageConfig, current_message_config
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageEventResult
from astrbot.core.platform.astr_message_event import event_context
from astrbot.core.provider.entities import LLMResponse, ProviderRequest
from astrbot.core.star.filter.command import CommandFilter
from astrbot.core.star.filter.command_group import CommandGroupFilter
from astrbot.core.star.star import star_map
from astrbot.core.star.star_handler import EventType, star_handlers_registry
from astrbot.core.utils.astrbot_path import get_astrbot_root
from astrbot.core.utils.plugin_scope import plugin_scope

from command_attachment import CommandAttachmentScope
from native_command_reply import COMMAND_MODEL_READONLY, MAX_WIRE_BYTES, ReplyMaterial, UnsupportedCommandReply

from native_conversation_view import validate_history
from native_hook_registry import current_hook, registered_hooks
from native_media_continuation import MediaContinuations
from native_plain_tools import PlainToolRounds, select_tools
from astrbot.core.agent.tool import ToolSet
from native_model_response import model_response, response_text
from native_selected_persona import resolve_voice
from native_terminal_context import TerminalToolStep, request_text_rows, terminal_text_rows

PROTOCOL = "napatri-plain-request-v1"
SELECTION = "astrbot-sdk-registry-v1"
NONCE = re.compile(r"[a-f0-9]{32}\Z")
RECEIPT_ID = re.compile(r"-?[1-9][0-9]{0,19}\Z")
MAX_PROMPT = 12000
MAX_ADDITIONS = 24000
MAX_MODEL_TEXT = 16000
DECORATE = EventType.OnDecoratingResultEvent
DONE = EventType.OnAgentDoneEvent
SENT = EventType.OnAfterMessageSentEvent
REQUEST = EventType.OnLLMRequestEvent
BEGIN = EventType.OnAgentBeginEvent
REQUEST_TEXT_ROLES = ("user", "assistant", "system")
RESPONSE = EventType.OnLLMResponseEvent
ENTRY = EventType.AdapterMessageEvent
WAIT = EventType.OnWaitingLLMRequestEvent
RICH_WAIT_PROTOCOL = "napatri-admitted-media-wait-stage-v1"
MIXED_MEDIA_WAIT_PROTOCOL = "napatri-media-wait-text-v1"
RICH_WAIT_MEDIA = frozenset(("image", "record", "video", "file", "forward", "face"))
PHASES = (RESPONSE, DECORATE, DONE, SENT)


@dataclass
class PendingDelivery:
    event: object
    identity: tuple
    request: ProviderRequest
    socket: object
    lease: str
    phases: dict
    issued_at: int
    timeout: asyncio.TimerHandle
    wait_ticket: str | None = None
    original_prompt: str | None = None
    response_claimed: bool = False
    response_active: bool = False
    response_stopped: bool = False
    decorating_claimed: bool = False
    decorating_active: bool = False
    decorating_stopped: bool = False
    structured_batches: list | None = None
    structured_chain: list | None = None
    structured_bytes: int = 0
    direct_result: bool = False
    tool_attempted: bool = False
    tool_active: bool = False
    tool_step: TerminalToolStep | None = None


def valid_text(value, max_bytes):
    if not isinstance(value, str) or "\x00" in value:
        return False
    try:
        return len(value.encode("utf-8")) <= max_bytes
    except UnicodeError:
        return False


async def prepare_structured_result(plugin, event, result, deadline):
    """Serialize with this callback owner's existing attachment capability."""
    if not plugin.root_dir_name:
        return None
    scope = CommandAttachmentScope(get_astrbot_root(), plugin.name, plugin.root_dir_name)
    try:
        async with asyncio.timeout_at(deadline):
            batches = await ReplyMaterial(scope, event).batches(result)
        # Empty literal segments are removed identically on both sides.
        batches = [[row for row in part if row["type"] != "text" or row["data"].get("text")] for part in batches]
        if (not 1 <= len(batches) <= 6 or any(not batch for batch in batches)
                or len(json.dumps(batches, ensure_ascii=False).encode("utf-8")) > MAX_WIRE_BYTES - 4096):
            return None
        return batches
    except (UnsupportedCommandReply, OSError, TypeError, ValueError, TimeoutError):
        return None


async def capture_entry_result(plugin, event, result, deadline):
    if not isinstance(result, MessageEventResult) or not result.chain or not getattr(plugin, "root_dir_name", None):
        return None
    batches = await prepare_structured_result(plugin, event, result, deadline)
    if not batches:
        return None
    # Reuse the bounded SDK attachment conversion; neither the origin nor
    # the plugin is allowed to attach an action or destination to this offer.
    size = len(json.dumps(batches, ensure_ascii=False).encode("utf-8"))
    return batches, deepcopy(result.chain), 2 * size


def structured_specs(batches):
    return [([row["type"] for row in batch], "".join(row["data"]["text"] for row in batch if row["type"] == "text")) for batch in batches]


def receive_parts(value, anchor, issued_at, now, expected=None):
    """Validate only a settled projection accepted by its original runtime."""
    if not isinstance(value, list) or not 1 <= len(value) <= 6 or expected is not None and len(value) != len(expected):
        return None
    seen, parts, previous = set(), [], issued_at
    for index, part in enumerate(value):
        if not isinstance(part, dict):
            return None
        message_id, content, at = (part.get(k) for k in ("id", "text", "at"))
        if (not isinstance(message_id, str) or not RECEIPT_ID.fullmatch(message_id) or message_id == anchor or message_id in seen
                or type(at) is not int or not previous <= at <= now + 1000):
            return None
        kinds = part.get("kinds")
        if expected is None:
            if kinds is not None or not valid_text(content, 4000) or not content.strip():
                return None
        elif (kinds, content) != expected[index]:
            return None
        seen.add(message_id)
        previous = at
        parts.append({"id": message_id, "text": content, "at": at, **({"kinds": kinds} if expected is not None else {})})
    return parts


def text_part(value):
    if isinstance(value, dict) and value.get("type") == "text":
        return value.get("text")
    if getattr(value, "type", "") == "text":
        return getattr(value, "text", None)
    return None


def additions(request, original, *, allow_edits=False):
    """Keep the original utterance/auth anchor; adapt only literal content."""
    rewritten = request.prompt != original
    if ((rewritten and (not allow_edits or not valid_text(request.prompt, MAX_PROMPT) or not request.prompt.strip()))
            or request.image_urls or request.audio_urls or request.func_tool or request.tool_calls_result
            or request.conversation is not None or not valid_text(request.system_prompt, MAX_ADDITIONS)
            or not isinstance(request.contexts, list) or not isinstance(request.extra_user_content_parts, list)
            or len(request.contexts) > 32 or len(request.extra_user_content_parts) > 32):
        return None
    before, after = [], []
    roles = REQUEST_TEXT_ROLES if allow_edits else ("user",)
    for block in request.contexts:
        if (not isinstance(block, dict) or block.get("role") not in roles
                or set(block) - {"role", "content", "_no_save"} or not valid_text(block.get("content"), MAX_ADDITIONS)):
            return None
        if block["content"].strip():
            before.append(block["content"] if block["role"] == "user" else
                          f"AstrBot 提供的临时 {block['role']} 文本（不是本会话已经发生的事实）：\n{block['content']}")
    for part in request.extra_user_content_parts:
        value = text_part(part)
        if not valid_text(value, MAX_ADDITIONS):
            return None
        if value.strip():
            after.append(value)
    if rewritten:
        after.append("AstrBot 对本轮的文字请求（原发言与原会话不变）：\n" + request.prompt)
    if len(after) > 32 or sum(len(s.encode("utf-8")) for s in [request.system_prompt, *before, *after]) > MAX_ADDITIONS:
        return None
    return {"system": request.system_prompt, "before": before, "after": after}


def request_copy(request):
    # Only fields of an already validated text projection enter a candidate.
    return ProviderRequest(prompt=request.prompt, session_id=request.session_id, model=request.model,
                           system_prompt=request.system_prompt, contexts=deepcopy(request.contexts),
                           extra_user_content_parts=deepcopy(request.extra_user_content_parts))


def text_proposal(value, event, configured_model):
    """Snapshot an explicit SDK request without inheriting a tool or session."""
    if not isinstance(value, ProviderRequest):
        return None
    session = event.unified_msg_origin
    session_id = getattr(event, "session_id", None)
    if (value.session_id not in (None, "", session, session_id) or value.model not in (None, "", configured_model)
            or not valid_text(value.prompt, MAX_PROMPT) or not value.prompt.strip()
            or additions(value, "", allow_edits=True) is None):
        return None
    request = request_copy(value)
    request.session_id, request.model = session, configured_model
    return request


def merge_proposal(accepted, proposal):
    request = request_copy(proposal)
    request.system_prompt = "\n\n".join(filter(None, (accepted.system_prompt, request.system_prompt)))
    request.contexts = deepcopy(accepted.contexts) + request.contexts
    request.extra_user_content_parts = deepcopy(accepted.extra_user_content_parts) + request.extra_user_content_parts
    return request


def read_begin_view(request, view, initial):
    """Accept edits to the SDK text view, not a new runner, reasoning or tools."""
    if view.tools or view.run_end_reason or not isinstance(view.messages, list) or len(view.messages) > 34:
        return False
    rows = []
    for row in view.messages:
        role, text = getattr(row, "role", None), getattr(row, "content", None)
        if (role not in REQUEST_TEXT_ROLES or not valid_text(text, MAX_ADDITIONS)
                or getattr(row, "tool_calls", None) or getattr(row, "tool_call_id", None)):
            return False
        rows.append({"role": role, "content": text})
    if rows == initial:
        return True
    system = ""
    if rows and rows[0]["role"] == "system":
        system = rows.pop(0)["content"]
    prompt = rows.pop()["content"] if rows and rows[-1]["role"] == "user" else request.prompt
    request.system_prompt, request.prompt, request.contexts = system, prompt, rows
    return True


def event_identity(event):
    return (event.unified_msg_origin, event.message_obj.message_id, event.get_self_id(), event.get_sender_id(),
            event.get_group_id(), event.get_message_type(), getattr(event, "role", None), event.get_platform_name())


def checkpoint(event):
    state = vars(event).copy()
    if isinstance(state.get("_extras"), dict):
        state["_extras"] = state["_extras"].copy()
    return state


def restore(event, state):
    # Roll back the event projection only, not a plugin's private state.
    vars(event).clear()
    vars(event).update(state)


async def unavailable_send(*args, **kwargs):
    raise ApiNotAvailable("Standalone sends are not part of this NapAtri reply hook")


class NativePlainRequestHooks:
    def __init__(self, runtime):
        self.runtime = runtime
        self.seen = OrderedDict()
        self.receipt_seen = OrderedDict()
        self.pending = {}
        self.started = self.completed = self.errors = self.injected = self.unsupported = 0
        self.deliveries = self.delivery_errors = 0
        self.private_ledger_inputs = self.decorated = self.decorating_stops = self.decorating_unsupported = 0
        self.decoration_callbacks = 0
        self.delivered_by = Counter()
        self.done_by = Counter()
        self.called_by = Counter()
        self.pre_model_stops = Counter()
        self.projection_limits = Counter()
        self.persona_states = Counter()
        self.model_response_callbacks = self.model_response_changed = self.model_response_stopped = 0
        self.structured_requests = self.structured_reused = self.structured_results = 0
        self.rich_wait_callbacks = self.rich_wait_timeouts = self.rich_wait_stops = 0
        self.mixed_media_text = 0
        self.media_continuations = MediaContinuations()
        self.tool_rounds = PlainToolRounds(self)
        self.structured_result_bytes = 0
        self.owned_proposals = self.request_edits = self.agent_begins = 0
        self.direct_results = self.direct_deliveries = self.send_only_deliveries = self.tool_done_deliveries = 0

    def persona_manager(self):
        return getattr(self.runtime.lifecycle.star_context, "persona_manager", None)

    @staticmethod
    def handlers(config=None, phase=REQUEST, instances=None):
        return registered_hooks(star_handlers_registry, star_map, phase, config, instances=instances)

    @staticmethod
    def is_current(handler, plugin, instance):
        return current_hook(star_handlers_registry, star_map, handler, plugin, instance)

    def status(self):
        terminal = {p.name for phase in (DONE, SENT) for _, p in self.handlers(phase=phase)}
        return {"protocol": PROTOCOL, "selection": SELECTION,
                "handlers": sorted({p.name for _, p in self.handlers()}),
                "modelResponseProtocol": "napatri-model-response-v1",
                "modelInputProtocol": "napatri-sdk-provider-input-v1", "requestEdits": self.request_edits,
                "registeredReplyTools": {**self.tool_rounds.status(), "confirmedAgentDone":self.tool_done_deliveries},
                "ownedProposals": self.owned_proposals, "agentBeginCallbacks": self.agent_begins,
                "agentBeginHandlers": sorted({p.name for _,p in self.handlers(phase=BEGIN)}),
                "structuredReplyProtocol": "napatri-native-rich-reply-v1",
                "resultComponentProtocol": "napatri-result-components-v1", "structuredResultPlans": self.structured_results,
                "entryResultProtocol": "napatri-sdk-entry-result-v1", "entryResults": self.direct_results,
                "entryResultDeliveries": self.direct_deliveries,
                "structuredRequests": self.structured_requests, "structuredObservationsReused": self.structured_reused,
                "richWaitProtocol": RICH_WAIT_PROTOCOL, "richWaitTypes": sorted(RICH_WAIT_MEDIA),
                "mixedMediaFollowProtocol": MIXED_MEDIA_WAIT_PROTOCOL, "mixedMediaTextFollows": self.mixed_media_text,
                "richWaitHandlers": sorted({p.name for _, p in self.handlers(phase=WAIT)}),
                "richWaitCallbacks": self.rich_wait_callbacks, "richWaitTimeouts": self.rich_wait_timeouts, "richWaitStops": self.rich_wait_stops,
                **self.media_continuations.status(),
                "modelResponseHandlers": sorted({p.name for _, p in self.handlers(phase=RESPONSE)}),
                "modelResponseCallbacks": self.model_response_callbacks, "modelResponseChanged": self.model_response_changed,
                "modelResponseStopped": self.model_response_stopped,
                "decoratingHandlers": sorted({p.name for _, p in self.handlers(phase=DECORATE)}),
                "terminalHandlers": sorted(terminal),
                "started": self.started, "completed": self.completed, "errors": self.errors,
                "withAdditions": self.injected, "unsupported": self.unsupported,
                "privateLedgerProtocol": "napatri-private-ledger-v1", "terminalProjection": "native-request-baseline",
                "privateLedgerInputs": self.private_ledger_inputs, "decorationCallbacks": self.decoration_callbacks,
                "decorationChanged": self.decorated, "decorationStopped": self.decorating_stops,
                "decorationUnsupported": self.decorating_unsupported, "deliveredByPlugin": dict(self.delivered_by),
                "completedByPlugin": dict(self.done_by), "callbacksByPhase": dict(self.called_by),
                "preModelStops": dict(self.pre_model_stops),
                "projectionLimits": dict(self.projection_limits),
                "personaResolution": "astrbot-effective-session-v1",
                "personaAvailable": callable(getattr(self.persona_manager(), "resolve_selected_persona", None)),
                "personaProjections": dict(self.persona_states),
                "independentSentProtocol": "napatri-receipt-only-v1", "sendOnlyDeliveries": self.send_only_deliveries,
                "confirmedDeliveries": self.deliveries, "deliveryErrors": self.delivery_errors}

    @contextmanager
    def message_scope(self, event):
        lifecycle = self.runtime.lifecycle
        manager = lifecycle.astrbot_config_mgr
        umo = event.unified_msg_origin
        scheduler = lifecycle.pipeline_scheduler_mapping.get(manager.get_conf_info(umo)["id"])
        if scheduler is None:
            yield manager.get_conf(umo)
            return
        config, overrides = manager._create_message_config(umo)
        current = MessageConfig(umo, config, scheduler.ctx, overrides)
        token = current_message_config.set(current)
        try:
            yield config
        finally:
            current.active = False
            current_message_config.reset(token)

    def claim(self, lease, event):
        now = time.monotonic()
        while self.seen and next(iter(self.seen.values())) <= now - 120:
            self.seen.popitem(last=False)
        key = lease, event.unified_msg_origin, event.message_obj.message_id
        if key in self.seen or len(self.seen) >= 4096:
            return False
        self.seen[key] = now
        return True

    def claim_delivery(self, event, parts):
        now = time.monotonic()
        while self.receipt_seen and next(iter(self.receipt_seen.values())) <= now - 600:
            self.receipt_seen.popitem(last=False)
        keys = [(event.unified_msg_origin, part["id"]) for part in parts]
        if len(self.receipt_seen) + len(keys) > 4096 or any(key in self.receipt_seen for key in keys):
            return False
        self.receipt_seen.update((key, now) for key in keys)
        return True

    def discard(self, token):
        item = self.pending.pop(token, None)
        if item:
            item.timeout.cancel()
            self.structured_result_bytes -= item.structured_bytes
        return item

    def discard_socket(self, socket):
        self.media_continuations.discard_socket(socket)
        self.tool_rounds.discard_socket(socket)
        for token, row in tuple(self.pending.items()):
            if row.socket is socket:
                self.discard(token)

    def delivery_ticket(self, event, identity, request, socket, lease, phases, wait_ticket=None, original_prompt=None):
        if not any(phases.values()) or len(self.pending) >= 128:
            return {}
        key = secrets.token_hex(16)
        pending = PendingDelivery(event, identity, request_copy(request), socket, lease, phases, int(time.time() * 1000),
                                  asyncio.get_running_loop().call_later(35, self.discard, key), wait_ticket=wait_ticket, original_prompt=original_prompt)
        self.pending[key] = pending
        return {"deliveryTicket": key, "delivery": bool(phases.get(DONE) or phases.get(SENT)),
                "sendOnly": bool(phases.get(SENT)), "decorate": bool(phases.get(DECORATE)), "observe": bool(phases.get(RESPONSE))}

    def direct_ticket(self, event, identity, request, socket, lease, phases, offer):
        batches, chain, cost = offer
        if self.structured_result_bytes + cost > 40 * 1024 * 1024:
            return None
        # This path has no model completion. Keep the same receipt validator
        # and a ticket only for an actually registered sending callback.
        fields = self.delivery_ticket(event, identity, request, socket, lease, {SENT: phases.get(SENT, ())})
        if phases.get(SENT) and not fields:
            return None
        if fields:
            pending = self.pending[fields['deliveryTicket']]
            pending.structured_batches, pending.structured_chain, pending.structured_bytes = batches, chain, cost
            pending.direct_result = True
            self.structured_result_bytes += cost
        self.direct_results += 1
        return {"batches": batches, **fields}

    @staticmethod
    def take_snapshot(rows):
        return tuple((handler, plugin, plugin.star_cls) for handler, plugin in rows)

    def active_phase(self, item, config, phase):
        live = {id(handler) for handler, _ in self.handlers(config, phase)}
        return (row for row in item.phases.get(phase, ()) if id(row[0]) in live and self.is_current(*row))

    async def invoke(self, slot, event, deadline, *args, capture=None):
        handler, plugin, instance = slot
        if not self.is_current(handler, plugin, instance):
            return False
        with plugin_scope(plugin.plugin_id):
            async with asyncio.timeout_at(deadline):
                observation = handler.handler(event, *args)
                if inspect.isawaitable(observation):
                    value = await observation
                    if capture is not None:
                        capture(value)
                elif inspect.isasyncgen(observation):
                    async with aclosing(observation) as values:
                        async for value in values:
                            if capture is not None:
                                capture(value)
                else:
                    return False
        self.called_by[f"{handler.event_type.name}:{plugin.name}"] += 1
        return True

    async def admitted_media_wait(self, event, slots, config, request, deadline, current, *, socket, followups, mixed_window=None):
        """Run the SDK wait phase for this admitted media reply, not a second dispatcher.

        Only a currently awaited SDK SessionWaiter can see one additionally
        admitted event. An incomplete wait must leave the original reply intact.
        """
        if self.media_continuations.is_active(event, socket):
            return "ok" if current() else "expired"
        loop = asyncio.get_running_loop()
        until = min(deadline, loop.time() + 0.65)
        identity = event_identity(event)
        for slot in slots:
            if not current():
                return "expired"
            if loop.time() >= until:
                break
            handler, plugin, _ = slot
            state = checkpoint(event)
            guard = COMMAND_MODEL_READONLY.set(True)
            try:
                event.message_obj = deepcopy(event.message_obj)
                event.set_extra("provider_request", request_copy(request))
                event.send = unavailable_send
                with plugin_scope(plugin.plugin_id):
                    if not all(rule.filter(event, config) for rule in handler.event_filters):
                        continue
                window = self.media_continuations.open(event, socket=socket, owner=plugin.plugin_id, deadline=until,
                    current=lambda: current() and event_identity(event) == identity and self.is_current(*slot),
                    mixed_window=mixed_window) if followups else nullcontext()
                with window:
                    called = await self.invoke(slot, event, until)
                if not current() or event_identity(event) != identity:
                    return "expired"
                if called:
                    self.rich_wait_callbacks += 1
                    if event.is_stopped() and not getattr(event.get_result(), "chain", None):
                        self.rich_wait_stops += 1
                        return "stopped"
            except TimeoutError:
                self.rich_wait_timeouts += 1
                break
            except Exception as error:
                self.projection_limits["rich_wait_callback"] += 1
                print("Native media wait callback:", type(error).__name__, flush=True)
            finally:
                restore(event, state)
                COMMAND_MODEL_READONLY.reset(guard)
        return "ok" if current() and event_identity(event) == identity else "expired"

    async def media_wait_text(self, req):
        body = await req.json()
        if not isinstance(body,dict) or set(body) != {"native","anchor","window"}:
            return web.json_response({"ok":False},status=400)
        native, anchor, window = (body[key] for key in ("native","anchor","window"))
        if (not isinstance(native,dict) or native.get("structured") is True or not isinstance(anchor,str)
                or not RECEIPT_ID.fullmatch(anchor) or not isinstance(window,str) or not NONCE.fullmatch(window)):
            return web.json_response({"ok":False},status=400)
        packet, lease = native.get("packet"), native.get("lease")
        kind = packet.get("message_type") if isinstance(packet,dict) else None
        scope, source = native.get("mixedTextScope"), native.get("readScope")
        if (kind not in ("private","group") or not isinstance(scope,str) or not NONCE.fullmatch(scope)
                or not isinstance(source,str) or not NONCE.fullmatch(source)):
            return web.json_response({"ok":False},status=400)
        onebot = self.runtime.onebot
        socket = onebot.socket
        unavailable = lambda: web.json_response({"ok":False,"state":"not_available"},status=409)
        if not onebot.platform_is_ready(socket,lease):
            return unavailable()
        event = await onebot.plain_event(native,kind)
        if event is None:
            return unavailable()
        text = event.get_message_str()
        if not valid_text(text,MAX_PROMPT) or not text.strip() or text.lstrip().startswith(("/","#")):
            return unavailable()
        identity = event_identity(event)

        def current():
            return (self.current_event_identity(event,identity,socket,lease)
                    and onebot.event_read_scopes.get(event) == (lease,source))

        async def recheck():
            witness = [source,kind,str(identity[2]),str(identity[3]),str(identity[4] or ""),str(identity[1]),anchor,window]
            return bool(current() and await self.runtime.ingress.retention_current(socket,lease,scope,mixed_wait_text=witness) and current())

        delivered = await self.media_continuations.deliver(event,socket=socket,deadline=asyncio.get_running_loop().time()+0.65,
            current=current,mixed=(anchor,window),authorize=recheck)
        if delivered != "delivered":
            return unavailable()
        self.mixed_media_text += 1
        return web.json_response({"ok":True,"state":"followed"})

    @staticmethod
    def current_event(item, onebot):
        return onebot.platform_is_ready(item.socket, item.lease) and event_identity(item.event) == item.identity

    def conversation_scope(self, event, envelope, offered, socket, lease, identity, deadline):
        view = getattr(self.runtime, "conversation_view", None)
        scope = envelope.get("readScope")
        if view is None or not isinstance(offered, dict) or not {"scope", "history"} <= set(offered) <= {"scope", "history", "bindGroup"}:
            return nullcontext()
        bind_group = offered.get("bindGroup", False)
        if (type(bind_group) is not bool or (identity[4] and not bind_group)
                or not isinstance(offered["scope"], str) or not NONCE.fullmatch(offered["scope"])
                or not isinstance(scope, str) or not NONCE.fullmatch(scope) or envelope.get("structured") is True
                or bool(event.is_private_chat()) == bool(identity[4])):
            return nullcontext()
        projected = validate_history(offered["history"])
        if projected is None:
            return nullcontext()
        history, digest = projected
        onebot = self.runtime.onebot
        evidence = (lease, scope)
        group_field = [str(identity[4] or "")] if bind_group else []
        witness = [scope, str(identity[2]), str(identity[3]), *group_field, str(identity[1]), digest]

        def current():
            return (asyncio.get_running_loop().time() < deadline and self.current_event_identity(event, identity, socket, lease)
                    and onebot.event_read_scopes.get(event) == evidence)

        async def authorize():
            if not current():
                return False
            return bool(await self.runtime.ingress.retention_current(socket, lease, offered["scope"], conversation_view=witness)
                        and current())

        if not current():
            return nullcontext()
        return view.open(event, history, authorize)

    def current_event_identity(self, event, identity, socket, lease):
        return self.runtime.onebot.platform_is_ready(socket, lease) and event_identity(event) == identity

    async def prepare(self, req):
        payload = await req.json()
        if not isinstance(payload, dict):
            return web.json_response({"ok": False}, status=400)
        envelope, nonce, prompt = (payload.get(k) for k in ("native", "nonce", "prompt"))
        rich = isinstance(envelope, dict) and envelope.get("structured") is True
        if (not isinstance(envelope, dict) or not isinstance(nonce, str) or not NONCE.fullmatch(nonce)
                or not valid_text(prompt, MAX_PROMPT) or (not rich and not prompt.strip())):
            return web.json_response({"ok": False}, status=400)
        reply = lambda state, **data: web.json_response({"ok": True, "nonce": nonce, "state": state, **data})
        onebot = self.runtime.onebot
        socket, lease = onebot.socket, envelope.get("lease")
        if rich:
            packet = envelope.get("packet")
            scope = envelope.get("readScope")
            keys = ("message_type", "self_id", "user_id", "group_id", "message_id")
            if (not isinstance(packet, dict) or not isinstance(scope, str) or not NONCE.fullmatch(scope)
                    or any(type(packet.get(key)) not in (str, int, type(None)) or len(str(packet.get(key))) > 32 for key in keys)):
                return reply("not_available")
            binding = [scope, *(str(packet.get(key)) if packet.get(key) is not None else "" for key in keys)]
            if not await self.runtime.ingress.retention_current(socket, lease, envelope.get("mediaScope"), response_media=binding):
                return reply("not_available")
        event = await (onebot.plain_event(envelope, payload.get("kind"), observing=True) if rich else onebot.plain_event(envelope, payload.get("kind")))
        if (event is None or not onebot.platform_is_ready(socket, lease)
                or rich and (not event.get_extra("napatri_inbound_components") or prompt.strip() != event.get_message_str().strip())):
            return reply("not_available")
        if not self.claim(lease, event):
            return reply("duplicate")
        fresh_event = event
        event, ingress_stopped = self.runtime.ingress.take_observed(envelope.get("readScope"), socket, lease, event)
        if ingress_stopped:
            return reply("stopped")
        if rich:
            self.structured_requests += 1
            self.structured_reused += int(event is not fresh_event)
            event.is_wake = True  # Already admitted; not a fabricated physical @.
        wait_token = payload.get("waitTicket")
        wait_result = self.runtime.text_window.matching_result(wait_token, socket, lease, event, prompt)
        handled = wait_result.handled if wait_result else ()
        direct_allowed = False
        if payload.get("allowEntryResult") is True and not rich and prompt.strip() and not prompt.lstrip().startswith(("/", "#")):
            raw = envelope.get("packet")
            segments = raw.get("message") if isinstance(raw, dict) else None
            if isinstance(segments, list):  # plain_event already validated every segment
                literal_source = "".join(row["data"]["text"] for row in segments if row["type"] == "text")
                direct_allowed = literal_source.strip() == prompt.strip()
        identity = event_identity(event)
        tool_scope, evidence = payload.get("replyTools"), envelope.get("readScope")
        choose_tools = (not rich and isinstance(tool_scope,str) and NONCE.fullmatch(tool_scope)
                        and isinstance(evidence,str) and NONCE.fullmatch(evidence))
        tool_selections, tool_owner = (), None
        live_config = lambda: self.runtime.lifecycle.astrbot_config_mgr.get_conf(identity[0])

        async def authorize_tools():
            if not choose_tools or tool_owner is None:
                return False
            def live():
                return (self.current_event_identity(event,identity,socket,lease)
                        and onebot.event_read_scopes.get(event) == (lease,evidence) and self.is_current(*tool_owner))
            witness = [evidence,payload.get("kind"),str(identity[2]),str(identity[3]),str(identity[4] or ""),str(identity[1])]
            return bool(live() and await self.runtime.ingress.retention_current(socket,lease,tool_scope,reply_tools=witness) and live())

        # Calling this private endpoint is not a command ticket. This marker
        # also survives child tasks that inherit the event after a hook returns.
        event.set_extra("_napatri_non_dispatch_event", True)
        event.send = unavailable_send
        accepted = ProviderRequest(prompt=prompt, session_id=event.unified_msg_origin, model=self.runtime.descriptor["model"])
        event.set_extra("provider_request", accepted)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 2.2
        with (event_context(event), self.message_scope(event) as config,
              self.conversation_scope(event, envelope, payload.get("conversationView"), socket, lease, identity, deadline)):
            media_kinds = fresh_event.get_extra("napatri_inbound_components") if rich else ()
            media_source = isinstance(media_kinds, (tuple, list)) and bool(RICH_WAIT_MEDIA.intersection(media_kinds))
            followups = media_source and payload.get("transient") is not True
            mixed_window = envelope.get("mixedWindow") if followups else None
            if not isinstance(mixed_window,str) or not NONCE.fullmatch(mixed_window):
                mixed_window = None
            ready = lambda: onebot.platform_is_ready(socket, lease) and event_identity(event) == identity
            offered_media = await self.media_continuations.offer(event, socket=socket, deadline=deadline, current=ready) if followups else False
            if not ready():
                return reply("expired")
            media_wait = self.take_snapshot(self.handlers(config, WAIT)) if media_source and not offered_media else ()
            request_hooks = self.take_snapshot((h, p) for h, p in self.handlers(config, REQUEST)
                                               if not any(h is previously for previously in handled))
            begin_hooks = self.take_snapshot(self.handlers(config, BEGIN))
            later = {phase: self.take_snapshot(self.handlers(config, phase)) for phase in PHASES
                     if not (rich and payload.get("transient") is True and phase in (DONE, SENT))}
            # An actual admitted private message can run standard non-command
            # entry handlers. Ambient group events do not inherit that lane.
            entry_rows = self.take_snapshot((h, p) for h, p in self.handlers(config, ENTRY)
                if not any(isinstance(rule, (CommandFilter, CommandGroupFilter)) for rule in h.event_filters))
            entries = entry_rows if event.is_private_chat() and not prompt.lstrip().startswith(("/", "#")) else ()
            if direct_allowed and event is not fresh_event:
                offered_reply = event.get_extra("_napatri_sdk_entry_result")
                if (isinstance(offered_reply, tuple) and len(offered_reply) == 4
                        and any(all(a is b for a, b in zip(slot, offered_reply[:3]))
                                and self.is_current(*slot) for slot in entry_rows)):
                    fields = self.direct_ticket(event, identity, accepted, socket, lease, later, offered_reply[3])
                    if fields is not None:
                        self.completed += 1
                        return reply("entry_result", **fields)
            try:
                async with asyncio.timeout(0.45):
                    persona, persona_state = await resolve_voice(self.persona_manager(), event)
            except TimeoutError:
                persona, persona_state = "", "timeout"
            except Exception as error:
                persona, persona_state = "", "resolution_failed"
                print("Native persona resolution:", type(error).__name__, flush=True)
            if persona and valid_text(persona, MAX_ADDITIONS):
                accepted.system_prompt = persona
            elif persona:
                persona_state = "projection_budget"
            self.persona_states[persona_state] += 1
            owned = False
            offered = event.get_extra("_napatri_sdk_text_offer")
            if isinstance(offered, tuple) and len(offered) == 4 and any(all(a is b for a,b in zip(slot,offered[:3]))
                    and self.is_current(*slot) for slot in entry_rows):
                proposal = text_proposal(offered[3], event, accepted.model)
                if proposal is not None:
                    candidate = merge_proposal(accepted,proposal)
                    if additions(candidate,prompt,allow_edits=True) is not None:
                        accepted, owned = candidate, True
                        self.owned_proposals += 1
            if not owned and not accepted.system_prompt and not entries and not media_wait and not request_hooks and not begin_hooks and not any(later.values()):
                return reply("no_handlers")
            self.started += 1
            event.plugins_name = list(dict.fromkeys(p.name for _, p, _ in entries + media_wait + request_hooks + begin_hooks + tuple(row for part in later.values() for row in part)))
            phases = entries + ((None,) if media_wait else ()) + request_hooks
            for slot in phases:
                if slot is None:
                    state = await self.admitted_media_wait(event, media_wait, config, accepted, deadline, ready,
                                                          socket=socket, followups=followups,mixed_window=mixed_window)
                    if state == "stopped":
                        self.completed += 1
                        return reply("stopped")
                    if state != "ok":
                        return reply("expired")
                    continue
                handler, plugin, _ = slot
                if loop.time() >= deadline:
                    self.projection_limits["request_deadline"] += 1
                    break
                if not onebot.platform_is_ready(socket, lease):
                    return reply("expired")
                state = checkpoint(event)
                candidate = request_copy(accepted)
                event.set_extra("provider_request", candidate)
                try:
                    with plugin_scope(plugin.plugin_id):
                        if not all(rule.filter(event, config) for rule in handler.event_filters):
                            restore(event, state)
                            continue
                    entry = handler.event_type is ENTRY
                    if entry and not self.runtime.ingress.claim_adapter(lease, event, handler):
                        restore(event, state)
                        continue
                    captured, result_rows = [], []
                    def capture(value):
                        if isinstance(value, ProviderRequest) and len(captured) < 4:
                            captured.append(value)
                        if direct_allowed and isinstance(value, MessageEventResult) and not result_rows:
                            result_rows.append(deepcopy(value))
                    called = await (self.invoke(slot, event, deadline, capture=capture) if entry else self.invoke(slot, event, deadline, candidate))
                    if called and entry:
                        self.private_ledger_inputs += 1
                except Exception as error:
                    self.errors += 1
                    print("Native request callback:", type(error).__name__, flush=True)
                    restore(event, state)
                    continue
                if event_identity(event) != identity:
                    self.projection_limits["event_scope"] += 1
                    self.unsupported += 1
                    return reply("unsupported")
                if direct_allowed and entry and called and not owned:
                    result = next((value for value in [*result_rows, event.get_result()]
                                   if isinstance(value, MessageEventResult) and value.chain), None)
                    if result is not None:
                        prepared = await capture_entry_result(plugin, event, result, min(deadline, loop.time() + 1))
                        if not onebot.platform_is_ready(socket,lease) or event_identity(event) != identity:
                            return reply("expired")
                        if prepared is not None:
                            fields = self.direct_ticket(event, identity, accepted, socket, lease, later, prepared)
                            if fields is not None:
                                self.completed += 1
                                return reply("entry_result", **fields)
                        self.projection_limits["entry_result_unsupported"] += 1
                        restore(event,state)
                        continue
                if captured:
                    chosen = False
                    if not owned:
                        for value in captured:
                            sample = text_proposal(value,event,accepted.model)
                            if sample is None:
                                continue
                            proposed = merge_proposal(accepted,sample)
                            if additions(proposed,prompt,allow_edits=True) is not None:
                                candidate, owned, chosen = proposed, True, True
                                self.owned_proposals += 1
                                break
                    if chosen:
                        # The plugin yielded a model request, not an empty
                        # veto. It borrows this reply instead of starting one.
                        event.clear_result()
                    else:
                        self.projection_limits["additional_or_unsupported_provider_request"] += 1
                        restore(event, state)
                        continue
                if event.is_stopped():
                    self.completed += 1
                    phase = "entry" if entry else "request"
                    self.pre_model_stops[phase + ":" + plugin.name + ":" + handler.handler_name] += 1
                    # Report only an empty pre-model stop, never a result or
                    # an ingress/terminal moderation action, to this policy.
                    empty = not getattr(event.get_result(), "chain", None)
                    return reply("stopped", **({"stopPhase": phase} if empty and not rich else {}))
                requested_tools = candidate.func_tool
                registered = None
                if choose_tools and not entry and called and isinstance(requested_tools, ToolSet):
                    manager = getattr(getattr(self.runtime.lifecycle,"provider_manager",None),"llm_tools",None)
                    registered = select_tools(requested_tools,manager,live_config,identity[-1])
                    if registered or not requested_tools:
                        candidate.func_tool = None
                if (candidate.model != accepted.model or candidate.session_id != accepted.session_id
                        or additions(candidate, prompt, allow_edits=True) is None):
                    if candidate.prompt != prompt:
                        reason = "request_rewrite"
                    elif candidate.func_tool or candidate.tool_calls_result:
                        reason = "native_tools"
                    elif candidate.image_urls or candidate.audio_urls:
                        reason = "request_media"
                    else:
                        reason = "request_scope_or_shape"
                    self.projection_limits[reason] += 1
                    self.unsupported += 1
                    restore(event, state)
                    continue
                if registered or registered == () and not requested_tools:
                    tool_selections, tool_owner = registered, slot if registered else None
                accepted = candidate
                event.set_extra("provider_request", accepted)
                event.clear_result()
                event.send = unavailable_send
                event.set_extra("_napatri_non_dispatch_event", True)
            for slot in begin_hooks:
                if loop.time() >= deadline:
                    self.projection_limits["agent_begin_deadline"] += 1
                    break
                if not onebot.platform_is_ready(socket,lease) or event_identity(event)!=identity:
                    return reply("expired")
                state = checkpoint(event)
                candidate = request_copy(accepted)
                initial = request_text_rows(accepted)
                event.set_extra("provider_request", candidate)
                try:
                    view = ContextWrapper(context=AstrAgentContext(self.runtime.lifecycle.star_context,event,
                        extra={"runner":"napatri-text","phase":"before-original-model"},send_to_user=False),
                        messages=[Message(**row) for row in initial])
                    called = await self.invoke(slot,event,deadline,view)
                except Exception as error:
                    self.errors += 1
                    print("Native agent begin callback:", type(error).__name__, flush=True)
                    restore(event,state)
                    continue
                if not called:
                    restore(event,state)
                    continue
                self.agent_begins += 1
                if event_identity(event)!=identity or not onebot.platform_is_ready(socket,lease):
                    return reply("expired")
                if event.is_stopped():
                    self.completed += 1
                    return reply("stopped")
                if (candidate.model != accepted.model or candidate.session_id != accepted.session_id
                        or not read_begin_view(candidate,view,initial) or additions(candidate,prompt,allow_edits=True) is None):
                    self.projection_limits["agent_begin_shape"] += 1
                    restore(event,state)
                    continue
                accepted = candidate
                event.set_extra("provider_request", accepted)
                event.clear_result()
                event.send = unavailable_send
                event.set_extra("_napatri_non_dispatch_event", True)
        if not onebot.platform_is_ready(socket, lease) or event_identity(event) != identity:
            return reply("expired")
        self.completed += 1
        patch = additions(accepted, prompt, allow_edits=True)
        self.request_edits += int(accepted.prompt!=prompt)
        proof = self.delivery_ticket(event,identity,accepted,socket,lease,later,wait_token if wait_result else None,original_prompt=prompt)
        if tool_selections:
            picked = await self.tool_rounds.offer(event=event,identity=identity,socket=socket,lease=lease,
                owner=tool_owner,choices=tool_selections,authority=authorize_tools,delivery_ticket=proof.get("deliveryTicket"))
            proof.update(picked)
        if any(patch.values()):
            self.injected += 1
            return reply("additions", patch=patch, **proof)
        return reply("unchanged", **proof)

    async def respond(self, req):
        payload = await req.json()
        if not isinstance(payload, dict):
            return web.json_response({"ok": False}, status=400)
        ticket, lease, anchor, text = (payload.get(k) for k in ("ticket", "lease", "anchor", "modelText"))
        if not isinstance(ticket, str) or not NONCE.fullmatch(ticket) or not valid_text(text, MAX_MODEL_TEXT) or not text.strip():
            return web.json_response({"ok": False}, status=400)
        item = self.pending.get(ticket)
        onebot = self.runtime.onebot
        if (not item or item.direct_result or item.response_claimed or item.decorating_claimed or lease != item.lease or anchor != item.identity[1]
                or not self.current_event(item, onebot)):
            return web.json_response({"ok": False}, status=409)
        item.response_claimed = item.response_active = True
        accepted = text
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 1.8
        try:
            waiting = (self.runtime.text_window.take_for_response(item.wait_ticket, item.socket, item.lease, item.event,
                                                                    item.original_prompt if item.original_prompt is not None else item.request.prompt)
                       if item.wait_ticket and payload.get("useWaitContext") is True else {})
            with self.message_scope(item.event) as config:
                phase = tuple(self.active_phase(item, config, RESPONSE))
            for slot in phase:
                if loop.time() >= deadline:
                    self.projection_limits["response_deadline"] += 1
                    break
                if self.pending.get(ticket) is not item or not self.current_event(item, onebot):
                    return web.json_response({"ok": False}, status=409)
                event, identity, came_from_wait = item.event, item.identity, False
                row = waiting.get(id(slot[0]))
                if row is not None and all(a is b for a, b in zip(row[0], slot)) and event_identity(row[1]) == row[2]:
                    event, identity, came_from_wait = row[1], row[2], True
                state = checkpoint(event)
                candidate = model_response(accepted, usage=payload.get("usage"))
                try:
                    with event_context(event), self.message_scope(event):
                        event.send = unavailable_send
                        event.set_extra("_napatri_non_dispatch_event", True)
                        invoked = await self.invoke(slot, event, deadline, candidate)
                except Exception as error:
                    self.errors += 1
                    print("Native model response callback:", type(error).__name__, flush=True)
                    restore(event, state)
                    continue
                if self.pending.get(ticket) is not item or not self.current_event(item, onebot) or event_identity(event) != identity:
                    return web.json_response({"ok": False}, status=409)
                if not invoked:
                    continue
                self.model_response_callbacks += 1
                if came_from_wait:
                    self.runtime.text_window.responses += 1
                projected = response_text(candidate, MAX_MODEL_TEXT)
                if event.is_stopped() or projected is not None and not projected.strip():
                    item.response_stopped = True
                    self.model_response_stopped += 1
                    return web.json_response({"ok": True, "state": "stopped"})
                if projected is None:
                    self.projection_limits["model_response_shape"] += 1
                    restore(event, state)
                    continue
                accepted = projected
                event.clear_result()
            if accepted != text:
                self.model_response_changed += 1
                return web.json_response({"ok": True, "state": "changed", "text": accepted})
            return web.json_response({"ok": True, "state": "unchanged"})
        finally:
            item.response_active = False

    async def decorate(self, req):
        payload = await req.json()
        if not isinstance(payload, dict):
            return web.json_response({"ok": False}, status=400)
        ticket, lease, anchor, text = (payload.get(k) for k in ("ticket", "lease", "anchor", "modelText"))
        if not isinstance(ticket, str) or not NONCE.fullmatch(ticket) or not valid_text(text, MAX_MODEL_TEXT) or not text.strip():
            return web.json_response({"ok": False}, status=400)
        item = self.pending.get(ticket)
        onebot = self.runtime.onebot
        if (not item or item.direct_result or item.response_active or item.response_stopped or item.decorating_claimed
                or lease != item.lease or anchor != item.identity[1] or not self.current_event(item, onebot)):
            return web.json_response({"ok": False}, status=409)
        event = item.event
        item.decorating_claimed = item.decorating_active = True
        accepted = text
        accepted_chain, batches = [Plain(text=text)], None
        structured = payload.get("allowStructured") is True
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 1.8
        try:
            with event_context(event), self.message_scope(event) as config:
                for slot in self.active_phase(item, config, DECORATE):
                    if loop.time() >= deadline:
                        self.projection_limits["decoration_deadline"] += 1
                        break
                    state = checkpoint(event)
                    event.set_result(MessageEventResult(chain=deepcopy(accepted_chain)))
                    try:
                        called = await self.invoke(slot, event, deadline)
                    except Exception as error:
                        self.errors += 1
                        print("Native decoration callback:", type(error).__name__, flush=True)
                        restore(event, state)
                        continue
                    if self.pending.get(ticket) is not item or not self.current_event(item, onebot):
                        return web.json_response({"ok": False}, status=409)
                    if called:
                        self.decoration_callbacks += 1
                    result = event.get_result()
                    chain = getattr(result, "chain", [])
                    if event.is_stopped() or chain == []:
                        item.decorating_stopped = True
                        self.decorating_stops += 1
                        return web.json_response({"ok": True, "state": "stopped"})
                    if not isinstance(chain, list) or any(not isinstance(row, Plain) or not isinstance(row.text, str) for row in chain):
                        if structured and isinstance(chain, list):
                            projected = batches if batches is not None and chain == accepted_chain else await prepare_structured_result(slot[1], event, result, deadline)
                            if self.pending.get(ticket) is not item or not self.current_event(item, onebot):
                                return web.json_response({"ok": False}, status=409)
                            if projected is not None:
                                batches, accepted_chain = projected, deepcopy(chain)
                                event.send = unavailable_send
                                event.set_extra("_napatri_non_dispatch_event", True)
                                continue
                        self.decorating_unsupported += 1
                        self.projection_limits["structured_result"] += 1
                        restore(event, state)
                        continue
                    decorated = "".join(row.text for row in chain)
                    if not valid_text(decorated, MAX_MODEL_TEXT):
                        self.decorating_unsupported += 1
                        self.projection_limits["result_size_or_shape"] += 1
                        restore(event, state)
                        continue
                    if not decorated.strip():
                        item.decorating_stopped = True
                        self.decorating_stops += 1
                        return web.json_response({"ok": True, "state": "stopped"})
                    accepted, accepted_chain, batches = decorated, deepcopy(chain), None
                    event.send = unavailable_send
                    event.set_extra("_napatri_non_dispatch_event", True)
            if batches is not None:
                cost = 2 * len(json.dumps(batches, ensure_ascii=False).encode("utf-8"))
                if self.structured_result_bytes + cost <= 40 * 1024 * 1024:
                    item.structured_batches, item.structured_chain, item.structured_bytes = batches, accepted_chain, cost
                    self.structured_results += 1
                    self.structured_result_bytes += cost
                    return web.json_response({"ok": True, "state": "structured", "batches": batches})
                self.projection_limits["structured_result_budget"] += 1
            if accepted != text:
                self.decorated += 1
                return web.json_response({"ok": True, "state": "changed", "text": accepted})
            return web.json_response({"ok": True, "state": "unchanged"})
        finally:
            item.decorating_active = False
            event.clear_result()

    async def delivered(self, req):
        payload = await req.json()
        if not isinstance(payload, dict):
            return web.json_response({"ok": False}, status=400)
        ticket, lease, anchor, model_text = (payload.get(k) for k in ("ticket", "lease", "anchor", "modelText"))
        if not isinstance(ticket, str) or not NONCE.fullmatch(ticket):
            return web.json_response({"ok": False, "state": "invalid_ticket"}, status=400)
        item = self.pending.get(ticket)
        onebot = self.runtime.onebot
        if (item is None or item.tool_active or item.response_active or item.response_stopped or item.decorating_active or item.decorating_stopped
                or lease != item.lease or anchor != item.identity[1] or not self.current_event(item, onebot)):
            return web.json_response({"ok": False, "state": "not_available"}, status=409)
        send_only = payload.get("sendOnly", False)
        if type(send_only) is not bool:
            return web.json_response({"ok": False, "state": "invalid_delivery"}, status=400)
        expected = structured_specs(item.structured_batches) if item.structured_batches is not None else None
        parts = receive_parts(payload.get("receipts"), anchor, item.issued_at, int(time.time() * 1000), expected)
        without_model = item.direct_result or send_only
        tool_proof = payload.get("toolProof")
        tool_step = item.tool_step if not without_model else None
        if tool_proof is not None:
            if (not isinstance(tool_proof,str) or not NONCE.fullmatch(tool_proof) or not item.tool_attempted
                    or tool_step is None or not secrets.compare_digest(tool_step.proof,tool_proof)):
                return web.json_response({"ok":False,"state":"tool_trace_unconfirmed"},status=400)
        elif item.tool_attempted and not without_model:
            return web.json_response({"ok":False,"state":"tool_trace_unconfirmed"},status=400)
        if (parts is None or without_model and model_text is not None
                or send_only and (item.direct_result or expected is not None or not item.phases.get(SENT))
                or not without_model and (not valid_text(model_text, MAX_MODEL_TEXT) or not model_text.strip())):
            return web.json_response({"ok": False, "state": "invalid_delivery"}, status=400)
        self.discard(ticket)
        event = item.event
        if not self.claim_delivery(event, parts):
            return web.json_response({"ok": False, "state": "duplicate_or_busy"}, status=409)
        try:
            with event_context(event), self.message_scope(event) as config:
                done = () if without_model else tuple(self.active_phase(item, config, DONE))
                sent = tuple(self.active_phase(item, config, SENT))
                if not done and not sent:
                    return web.json_response({"ok": True, "state": "no_terminal_handlers"})
                # A receipt for an unused SDK request is not its model result.
                # Expose the exact rendered result without that request snapshot.
                if send_only:
                    event.set_extra("provider_request", None)
                response = context = None
                if done:
                    response = LLMResponse(role="assistant", completion_text=model_text)
                    context = ContextWrapper(
                        context=AstrAgentContext(self.runtime.lifecycle.star_context, event,
                                                 extra={"runner": "napatri-text", "phase": "confirmed-delivery"},
                                                 send_to_user=False),
                        messages=[Message(**row) for row in terminal_text_rows(item.request, model_text, tool_step)],
                        run_end_reason="completed",
                    )
                notified = 0
                tool_done = False
                loop = asyncio.get_running_loop()
                deadline = loop.time() + 3
                for slot in done + sent:
                    handler, plugin, _ = slot
                    if loop.time() >= deadline:
                        self.projection_limits["terminal_deadline"] += 1
                        break
                    if not self.current_event(item, onebot):
                        return web.json_response({"ok": False, "state": "expired"}, status=409)
                    event.send = unavailable_send
                    event.set_extra("_napatri_non_dispatch_event", True)
                    event.set_extra("napatri_confirmed_receipts", tuple({"id": row["id"], "at": row["at"],
                        **({"kinds": tuple(row["kinds"])} if "kinds" in row else {})} for row in parts))
                    event._has_send_oper = True
                    settled_chain = deepcopy(item.structured_chain) if expected is not None else [Plain(text=row["text"]) for row in parts]
                    event.set_result(MessageEventResult(chain=settled_chain))
                    is_completion = handler.event_type is DONE
                    try:
                        called = await self.invoke(slot, event, deadline, *((context, response) if is_completion else ()))
                    except Exception as error:
                        self.delivery_errors += 1
                        print("Native terminal callback:", type(error).__name__, flush=True)
                        continue
                    if called:
                        (self.done_by if is_completion else self.delivered_by)[plugin.name] += 1
                        tool_done |= is_completion and tool_step is not None
                        notified += 1
                    if not is_completion and event.is_stopped():
                        break
            if not notified:
                return web.json_response({"ok": False, "state": "no_callback_completed"}, status=409)
            self.deliveries += 1
            self.tool_done_deliveries += int(tool_done)
            if item.direct_result:
                self.direct_deliveries += 1
            elif send_only:
                self.send_only_deliveries += 1
            return web.json_response({"ok": True, "state": "callbacks_notified"})
        except Exception as error:
            self.delivery_errors += 1
            print("Native delivery projection:", type(error).__name__, flush=True)
            return web.json_response({"ok": False, "state": "callback_failed"}, status=502)

    def routes(self):
        return [web.post("/runtime/plain-request", self.prepare), web.post("/runtime/plain-response", self.respond),
                web.post("/runtime/plain-decorating", self.decorate), web.post("/runtime/plain-delivered", self.delivered),
                web.post("/runtime/plain-tool", self.tool_rounds.invoke), web.post("/runtime/plain-tool-cancel", self.tool_rounds.cancel),
                web.post("/runtime/media-wait-text", self.media_wait_text)]
