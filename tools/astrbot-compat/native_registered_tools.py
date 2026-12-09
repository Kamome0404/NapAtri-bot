# SPDX-License-Identifier: AGPL-3.0-or-later
"""Bind explicit SDK tool selections to the official live registry and caller."""
from __future__ import annotations

import asyncio
import json
import math
import re
from contextlib import aclosing
from copy import deepcopy
from dataclasses import dataclass
from functools import partial

from aiocqhttp.exceptions import ApiNotAvailable
from jsonschema import Draft202012Validator
from mcp.types import CallToolResult, TextContent
from astrbot.core.agent.handoff import HandoffTool
from astrbot.core.agent.mcp_client import MCPTool
from astrbot.core.agent.tool import FunctionTool
from astrbot.core.message.message_event_result import MessageChain, MessageEventResult
from astrbot.core.provider.func_tool_manager import _PermissionGuardedTool
from astrbot.core.resource_settings import ResourceRef, tool_ref
from astrbot.core.star.star import star_map
from astrbot.core.star.tool_execution import call_local_llm_tool
from astrbot.core.utils.plugin_scope import current_plugin_id, plugin_scope
from native_command_reply import COMMAND_MODEL_READONLY, MAX_SENDS, MAX_WIRE_BYTES
from native_group_management import registered_tool_actor
from native_hook_registry import enabled_on_session

PROTOCOL = "napatri-registered-command-tools-v1"
WIRE_NAME = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")


def call_method(tool):
    if callable(tool.handler):
        return "decorator_handler", tool.handler
    if type(tool).call is not FunctionTool.call:
        return "call", tool.call
    if callable(run := getattr(tool, "run", None)):
        return "run", run
    return "", None


def same_handler(left, right):
    return left is right or (getattr(left, "__self__", None) is not None
                             and getattr(left, "__self__", None) is getattr(right, "__self__", None)
                             and getattr(left, "__func__", None) is not None
                             and getattr(left, "__func__", None) is getattr(right, "__func__", None))


@dataclass(frozen=True, slots=True)
class RegisteredSelection:
    manager: object
    raw: FunctionTool
    owner: object
    instance: object
    module: str
    name: str
    caption: str
    schema: dict
    ref: object
    method: str
    handler: object
    config: object
    platform: str

    def current(self):
        method, handler = call_method(self.raw)
        return (self.raw.active is True and self.raw.name == self.name and self.raw.handler_module_path == self.module
                and self.raw.parameters == self.schema and self.raw.description == self.caption
                and star_map.get(self.module) is self.owner and self.owner.star_cls is self.instance
                and enabled_on_session(self.owner, self.config(), self.platform)
                and tool_ref(self.raw) == self.ref and method == self.method and same_handler(handler, self.handler)
                and any(item is self.raw for item in self.manager.func_list))


def select_registered(manager, supplied, config, platform):
    """Accept the actual SDK record or its permission wrapper, never a name guess."""
    if not isinstance(supplied, FunctionTool):
        return None
    if type(supplied) is _PermissionGuardedTool:
        if supplied._mgr is not manager or supplied.active is not True:
            return None
        raw = supplied._wrapped
    else:
        raw = supplied
    if (not isinstance(raw, FunctionTool) or isinstance(raw, (HandoffTool, MCPTool))
            or not any(item is raw for item in manager.func_list) or raw.active is not True
            or not isinstance(raw.name, str) or not WIRE_NAME.fullmatch(raw.name)
            or supplied.name != raw.name):
        return None
    module = raw.handler_module_path
    owner = star_map.get(module) if isinstance(module, str) else None
    if not enabled_on_session(owner, config(), platform) or not owner.root_dir_name:
        return None
    ref = tool_ref(raw)
    if type(ref) is not ResourceRef or ref.kind != "tool" or ref.source != "plugin" or ref.source_id != owner.plugin_id or ref.name != raw.name:
        return None
    method, handler = call_method(raw)
    if handler is None:
        return None
    # For a bound SDK handler method, don't adopt a stale plugin instance.
    # Programmatically registered partials may bind unrelated arguments.
    receiver = handler.args[0] if isinstance(handler, partial) and handler.args else getattr(handler, "__self__", None)
    owner_type = getattr(owner, "star_cls_type", None)
    if isinstance(owner_type, type) and isinstance(receiver, owner_type) and receiver is not owner.star_cls:
        return None
    schema = raw.parameters
    if not isinstance(raw.description, str) or not isinstance(schema, dict):
        return None
    try:
        Draft202012Validator.check_schema(schema)
        json.dumps(schema, ensure_ascii=False, allow_nan=False).encode("utf-8")
        raw.description.encode("utf-8")
    except Exception:
        return None
    return RegisteredSelection(manager, raw, owner, owner.star_cls, module, raw.name, raw.description,
                               deepcopy(schema), ref, method, handler, config, platform)


def status_result(text, *, error=False):
    return CallToolResult(content=[TextContent(type="text", text=text)], isError=error)


class ScopedRegisteredTool(FunctionTool):
    """Run SDK-owned callbacks; keep result preparation separate from delivery."""
    def __init__(self, selection, context, current, capture, outputs, stopping):
        super().__init__(selection.name, selection.caption, deepcopy(selection.schema))
        self.selection = selection
        self.original_context = context
        self.current = current
        self.capture = capture
        self.prepared_outputs = outputs
        self.stopping = stopping
        self.returned = 0

    async def call(self, context, **tool_args):
        selected = self.selection
        event = context.context.event

        def live():
            return (context is self.original_context and context.context.send_to_user is False
                    and COMMAND_MODEL_READONLY.get() and self.current() is True and selected.current())

        if not live():
            return status_result("The original registered tool is no longer available.", error=True)
        previous = event.get_result()
        previous_send = event.send
        details, prepared = [], []
        tool_error = capture_open = False
        lock = asyncio.Lock()

        async def collect(candidate):
            async with lock:
                if not capture_open or not live():
                    raise ApiNotAvailable("The original tool reply is no longer available")
                if not isinstance(candidate, MessageChain) or not candidate.chain:
                    raise ApiNotAvailable("The SDK tool did not return a usable reply chain")
                if not isinstance(candidate, MessageEventResult):
                    candidate = MessageEventResult(chain=candidate.chain)
                offer = await self.capture(selected, event, candidate)
                if not offer or not capture_open or not live():
                    raise ApiNotAvailable("The original tool reply could not be prepared")
                all_outputs = [row[1] for row in self.prepared_outputs] + prepared + [offer]
                if (sum(row[2] for row in all_outputs) > 2 * MAX_WIRE_BYTES
                        or sum(len(row[0]) for row in all_outputs) > MAX_SENDS):
                    raise ApiNotAvailable("The original tool reply exceeds the command writer budget")
                prepared.append(offer)  # Deferred to the command's real writer, not delivered here.

        args = tool_args
        if selected.method == "decorator_handler" and (props := selected.schema.get("properties")):
            args = {key: value for key, value in tool_args.items() if key in props}
        limit = selected.raw.execution_timeout
        if type(limit) not in (int, float) or not math.isfinite(limit) or limit <= 0:
            limit = context.tool_call_timeout
        try:
            with plugin_scope(selected.owner.plugin_id):
                permission = await selected.manager._check_tool_permission(selected.name, context, selected.ref.key)
                if permission is not None or not live():
                    return status_result("The original SDK did not authorize this tool call.", error=True)
                event.clear_result()
                capture_open = True
                event.send = collect
                def actor_current():
                    return capture_open and live() and current_plugin_id.get() == selected.owner.plugin_id

                async with asyncio.timeout(limit), aclosing(call_local_llm_tool(
                    context, selected.handler, selected.method, **args,
                )) as values:
                    with registered_tool_actor(event, actor_current):
                        async for value in values:
                            if not live():
                                return status_result("Tool context changed before it could return a result.", error=True)
                            candidate = event.get_result()
                            if getattr(candidate, "chain", None):
                                stopped_at_result = event.is_stopped()
                                await collect(candidate)
                                event.clear_result()
                                if stopped_at_result:
                                    event.stop_event()
                            if isinstance(value, str):
                                details.append(value)
                            elif isinstance(value, CallToolResult):
                                details.extend(item.text for item in value.content if isinstance(item, TextContent))
                                if value.structuredContent is not None:
                                    details.append(json.dumps(value.structuredContent, ensure_ascii=False, allow_nan=False))
                                tool_error |= value.isError or any(not isinstance(item, TextContent) for item in value.content)
                            elif value is not None:
                                tool_error = True
                            if sum(len(text.encode("utf-8")) for text in details) > 16000:
                                return status_result("The registered tool returned more data than this model request can carry.", error=True)
        except Exception as error:
            return status_result("The registered tool call did not complete: " + type(error).__name__, error=True)
        finally:
            # Do not resend the SDK helper's transient MessageEventResult from
            # the command generator. The original writer consumes it once below.
            capture_open = False
            event.send = previous_send
            stopped = event.is_stopped()
            if previous is None:
                event.clear_result()
            else:
                event.set_result(previous)
            if stopped and not event.is_stopped():
                event.stop_event()
        if not live():
            return status_result("Tool context changed before it could return a result.", error=True)
        self.returned += 1
        self.prepared_outputs.extend((selected, result) for result in prepared)
        if stopped and prepared:
            self.stopping.append(selected)
        prompt = "\n".join(details)
        if prepared:
            prompt += "\nThis tool returned a native reply for this command, prepared but not sent."
        if not prompt.strip():
            prompt = "The registered tool returned no text."
        return status_result(prompt.strip(), error=tool_error)
