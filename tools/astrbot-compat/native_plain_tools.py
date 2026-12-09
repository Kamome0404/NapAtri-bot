# SPDX-License-Identifier: AGPL-3.0-or-later
"""One explicitly registered SDK tool call within an admitted plain reply."""
from __future__ import annotations

import asyncio
import json
import re
import secrets
from copy import deepcopy
from dataclasses import dataclass

from aiohttp import web
from astrbot.core.agent.message import Message
from astrbot.core.agent.run_context import ContextWrapper
from astrbot.core.agent.tool import FunctionTool, ToolSet
from astrbot.core.astr_agent_runtime.context import AstrAgentContext
from astrbot.core.platform.astr_message_event import event_context
from astrbot.core.star.star_handler import EventType
from jsonschema import Draft202012Validator
from mcp.types import TextContent
from referencing import Registry
from native_command_reply import COMMAND_MODEL_READONLY, MAX_WIRE_BYTES
from native_hook_registry import enabled_on_session
from native_registered_tools import ScopedRegisteredTool, select_registered
from native_terminal_context import TOOL_TERMINAL_PROTOCOL, TerminalToolStep, request_text_rows

PROTOCOL = "napatri-sdk-reply-tools-v1"
NONCE = re.compile(r"[0-9a-f]{32}\Z")
CALL_ID = re.compile(r"[A-Za-z0-9_.-]{1,128}\Z")
MAX_TOOLS, MAX_SCHEMAS, MAX_ARGUMENTS, MAX_RESULT = 8, 12000, 1024, 4096


def byte_size(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))


def select_tools(value, manager, live_config, platform):
    if manager is None or not isinstance(value, ToolSet) or not 1 <= len(value) <= MAX_TOOLS:
        return ()
    result = tuple(select_registered(manager, item, live_config, platform) for item in value)
    if None in result or len({row.name for row in result}) != len(result):
        return ()
    return result


def no_duplicate_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate key in SDK tool arguments")
    return result


def arguments(value, selection):
    try:
        if not isinstance(value, str) or len(value.encode("utf-8")) > MAX_ARGUMENTS:
            return None
        args = json.loads(value, object_pairs_hook=no_duplicate_keys)
        if not isinstance(args, dict) or byte_size(args) > MAX_ARGUMENTS:
            return None
        # Permit ordinary local schema references, never a remote schema fetch.
        return args if Draft202012Validator(selection.schema, registry=Registry()).is_valid(args) else None
    except Exception:
        return None


@dataclass(eq=False, slots=True)
class Handoff:
    event: object
    identity: tuple
    socket: object
    lease: str
    owner: tuple
    choices: tuple
    authority: object
    delivery_ticket: str | None = None
    active: bool = True
    attempted: bool = False
    task: asyncio.Task | None = None
    timeout: asyncio.TimerHandle | None = None


class PlainToolRounds:
    def __init__(self, lane):
        self.lane = lane
        self.pending = {}
        self.offered = self.calls = self.results = self.denied = self.direct_results = 0

    def status(self):
        return {"protocol": PROTOCOL, "terminalProtocol": TOOL_TERMINAL_PROTOCOL,
                "offers": self.offered, "attemptedCalls": self.calls, "returnedCallbacks": self.results,
                "denied": self.denied, "preparedReplies": self.direct_results, "directSend": False}

    def drop(self, ticket):
        handoff = self.pending.pop(ticket, None)
        if handoff is not None:
            handoff.active = False
            handoff.timeout.cancel()
            if handoff.task and handoff.task is not asyncio.current_task() and not handoff.task.done():
                handoff.task.cancel()

    def discard_socket(self, socket):
        for ticket, row in tuple(self.pending.items()):
            if row.socket is socket:
                self.drop(ticket)

    async def offer(self, *, event, identity, socket, lease, owner, choices, authority, delivery_ticket=None):
        if not choices or len(self.pending) >= 96 or not await authority():
            return {}
        schemas = [{"type":"function", "function":{"name": item.name, "description": item.caption,
                    "parameters": item.schema}} for item in choices if item.current()]
        if len(schemas) != len(choices) or byte_size(schemas) > MAX_SCHEMAS:
            return {}
        ticket = secrets.token_hex(16)
        row = Handoff(event,identity,socket,lease,owner,choices,authority,delivery_ticket)
        row.timeout = asyncio.get_running_loop().call_later(24, self.drop, ticket)
        self.pending[ticket] = row
        self.offered += 1
        return {"toolTicket":ticket, "tools":schemas}

    def lookup(self, body):
        if not isinstance(body, dict):
            return None, None
        ticket = body.get("ticket")
        row = self.pending.get(ticket) if isinstance(ticket, str) and NONCE.fullmatch(ticket) else None
        if row is None or body.get("lease") != row.lease or body.get("anchor") != row.identity[1]:
            return None, None
        return ticket, row

    async def cancel(self, req):
        ticket, row = self.lookup(await req.json())
        if row is not None:
            self.drop(ticket)
        return web.json_response({"ok":True})

    async def invoke(self, req):
        body = await req.json()
        ticket, row = self.lookup(body)
        unavailable = lambda: web.json_response({"ok":False, "state":"not_available"}, status=409)
        if row is None or row.attempted or set(body)-{"ticket","lease","anchor","call","allowStructured"}:
            return unavailable()
        supplied = body.get("call")
        if not isinstance(supplied, dict) or set(supplied) != {"id","name","arguments"}:
            return unavailable()
        call_id = supplied["id"]
        selected = next((choice for choice in row.choices if choice.name == supplied["name"]), None)
        if selected is None or not isinstance(call_id, str) or not CALL_ID.fullmatch(call_id):
            return unavailable()
        # Burn the attempted call before the first await. Retrying an uncertain
        # SDK callback may re-run plugin-owned work and is never allowed.
        row.attempted = True
        row.task = asyncio.current_task()
        delivery = self.lane.pending.get(row.delivery_ticket)
        if (delivery is not None and not delivery.direct_result and delivery.event is row.event
                and delivery.identity == row.identity and delivery.socket is row.socket and delivery.lease == row.lease):
            delivery.tool_active = delivery.tool_attempted = True
        else:
            delivery = None
        try:
            args = arguments(supplied["arguments"], selected)
            if args is None:
                self.denied += 1
                return web.json_response({"ok":True,"state":"text","id":call_id,"content":"The SDK rejected the tool arguments."})
            async with asyncio.timeout(5):
                result = await self.execute(row,selected,args,body.get("allowStructured") is True)
            if result is None:
                self.denied += 1
                return unavailable()
            returned_text = result.pop("_callbackReturned", False)
            if (returned_text and delivery is not None and delivery is self.lane.pending.get(row.delivery_ticket)
                    and self.lane.current_event(delivery,self.lane.runtime.onebot)):
                proof = secrets.token_hex(16)
                delivery.tool_step = TerminalToolStep(proof,call_id,selected.name,supplied["arguments"],result["content"])
                result["continuationProof"] = proof
            return web.json_response({"ok":True, "id":call_id, **result})
        except TimeoutError:
            self.denied += 1
            return unavailable()
        except Exception as err:
            self.denied += 1
            print("Native ordinary tool callback:", type(err).__name__, flush=True)
            return unavailable()
        finally:
            if delivery is not None:
                delivery.tool_active = False
            self.drop(ticket)

    async def execute(self, row, selected, args, allow_structured):
        lane = self.lane
        if not await row.authority():
            return None
        event, owner = row.event, row.owner
        runtime = lane.runtime
        loop = asyncio.get_running_loop()
        live_config = lambda: runtime.lifecycle.astrbot_config_mgr.get_conf(row.identity[0])

        def current():
            return (row.active and selected.current() and lane.is_current(*owner)
                    and enabled_on_session(owner[1],live_config(),row.identity[-1])
                    and lane.current_event_identity(event,row.identity,row.socket,row.lease))

        async def hook(phase, *values):
            local = {owner[1].plugin_id:owner[2], selected.owner.plugin_id:selected.instance}
            deadline = loop.time() + 0.40
            for slot in lane.take_snapshot(lane.handlers(live_config(),phase,local)):
                if not current() or event.is_stopped() or loop.time() >= deadline:
                    break
                schema = FunctionTool(selected.name,selected.caption,deepcopy(selected.schema))
                await lane.invoke(slot,event,deadline,schema,*deepcopy(values))

        from plain_request_hooks import SENT, capture_entry_result, checkpoint, restore, unavailable_send
        if not current() or event.is_stopped():
            return None
        saved = checkpoint(event)
        request = saved.get("_extras",{}).get("provider_request")
        initial = [Message(**part) for part in request_text_rows(request)] if request is not None else []
        with event_context(event), lane.message_scope(event):
            context = ContextWrapper(context=AstrAgentContext(runtime.lifecycle.star_context,event,
                extra={"runner":"napatri-plain-tool"},send_to_user=False),messages=initial,tool_call_timeout=3)
            prepared, stopped = [], []
            guard = COMMAND_MODEL_READONLY.set(True)

            async def capture(tool, source, result):
                if not allow_structured or source is not event or not current():
                    return None
                return await capture_entry_result(tool.owner,event,result,loop.time()+1.0)

            try:
                event.send = unavailable_send
                event.clear_result()
                await hook(EventType.OnUsingLLMToolEvent,args)
                if not current() or not await row.authority():
                    return None
                if event.is_stopped():
                    return {"state":"stopped"}
                tool = ScopedRegisteredTool(selected,context,current,capture,prepared,stopped)
                self.calls += 1
                response = await tool.call(context,**args)
                await hook(EventType.OnLLMToolRespondEvent,args,response)
                if not current() or not await row.authority() or not current():
                    return None
                self.results += tool.returned
                if prepared:
                    if (event.is_stopped() and not stopped or
                        await selected.manager._check_tool_permission(selected.name,context,selected.ref.key) is not None or
                        not current() or not await row.authority() or not current()):
                        return None
                    batches = [batch for _, offer in prepared for batch in offer[0]]
                    chain = [part for _, offer in prepared for part in offer[1]]
                    size = sum(offer[2] for _, offer in prepared)
                    if not 1 <= len(batches) <= 6 or size > 2 * (MAX_WIRE_BYTES - 4096):
                        return None
                    sent = lane.take_snapshot(lane.handlers(live_config(),SENT))
                    fields = request is not None and lane.direct_ticket(event,row.identity,request,row.socket,row.lease,{SENT:sent},(batches,chain,size))
                    if not fields:
                        return None
                    self.direct_results += 1
                    return {"state":"result",**fields}
                if event.is_stopped():
                    return {"state":"stopped"}
                content = "\n".join(part.text for part in response.content if isinstance(part,TextContent))
                valid_result = bool(content.strip() and "\x00" not in content and len(content.encode("utf-8")) <= MAX_RESULT)
                if not valid_result:
                    content = "The registered SDK tool returned no usable text within this reply's budget."
                return {"state":"text","content":content,"_callbackReturned":bool(valid_result and tool.returned)}
            finally:
                restore(event,saved)
                COMMAND_MODEL_READONLY.reset(guard)
