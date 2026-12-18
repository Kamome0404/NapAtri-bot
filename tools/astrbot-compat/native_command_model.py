# SPDX-License-Identifier: AGPL-3.0-or-later
"""One native command ProviderRequest on the admitted command's own lane."""
from __future__ import annotations

import asyncio
import inspect
import json
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import replace

from astrbot.core.agent.message import Message
from astrbot.core.agent.run_context import ContextWrapper
from astrbot.core.agent.tool import FunctionTool, ToolSet
from astrbot.core.star.star_handler import EventType
from astrbot.core.astr_agent_runtime.context import AstrAgentContext
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageEventResult
from native_command_reply import COMMAND_MODEL_READONLY
from native_hook_registry import enabled_on_session
from native_limits import read_limits
from native_registered_tools import PROTOCOL as REGISTERED_TOOLS_PROTOCOL, ScopedRegisteredTool, select_registered
from native_scoped_agent import MAX_TOOL_DEFINITIONS, declared_resource_capabilities
from native_public_tools import WEB_KEYS
from native_model_response import model_response, response_text
from native_selected_persona import resolve_voice
from native_terminal_context import request_text_rows, terminal_text_rows
from plain_request_hooks import (BEGIN, DECORATE, DONE, REQUEST, RESPONSE, SENT, additions, capture_entry_result, checkpoint,
    event_identity, read_begin_view, request_copy, restore, text_part, text_proposal, unavailable_send)


@contextmanager
def readonly_hook(event):
    send = event.send
    token = COMMAND_MODEL_READONLY.set(True)
    event.send = unavailable_send
    try:
        yield
    finally:
        event.send = send
        COMMAND_MODEL_READONLY.reset(token)


def runner_history(run):
    """Expose actual scoped history while keeping private model thinking internal."""
    output = []
    for item in run.messages:
        content = item.content
        if isinstance(content, list):
            content = [part.model_copy(deep=True) for part in content if part.type == "text"]
        output.append(item.model_copy(update={"content":content}, deep=True))
    return output


def command_tool_plan(value, manager, config, platform):
    """Resolve only the tool objects explicitly selected in this SDK request."""
    if value is None:
        return (), ()
    if type(value) is not ToolSet or not isinstance(value.tools, list) or len(value.tools) > MAX_TOOL_DEFINITIONS:
        return None
    resources, registered, names = [], [], set()
    for supplied in value.tools:
        original = declared_resource_capabilities(ToolSet([supplied]))
        if original:
            name = original[0]
            resources.append(name)
        else:
            selected = select_registered(manager, supplied, config, platform) if manager is not None else None
            if selected is None:
                return None
            name = selected.name
            registered.append(selected)
        if name in names:
            return None  # The platform model uses one identifier per tool.
        names.add(name)
    return tuple(resources), tuple(registered)


class NativeCommandModel:
    def __init__(self, runtime):
        self.runtime = runtime
        self.accepted = self.requested = self.confirmed = self.unserved = 0
        self.scoped_runs = self.registered_runs = self.registered_returns = self.registered_deliveries = 0

    def status(self):
        return {"protocol": "napatri-native-command-model-v1", "accepted": self.accepted,
                "requested": self.requested, "confirmed": self.confirmed, "unserved": self.unserved,
                "scopedAgentRuns": self.scoped_runs, "registeredToolProtocol": REGISTERED_TOOLS_PROTOCOL,
                "registeredToolRuns": self.registered_runs, "registeredToolReturns": self.registered_returns,
                "registeredToolReplyDeliveries": self.registered_deliveries}

    async def execute(self, event, writer, plugin, proposal):
        runtime, lane = self.runtime, self.runtime.plain_request
        onebot, socket, lease = runtime.onebot, runtime.onebot.socket, runtime.onebot.lease
        model, identity, instance = (runtime.descriptor or {}).get("model"), event_identity(event), plugin.star_cls
        def live_config():
            return runtime.lifecycle.astrbot_config_mgr.get_conf(identity[0])

        config = live_config()
        current = lambda: (onebot.platform_is_ready(socket,lease) and onebot.command_replies.get(event) is writer
            and writer.active and not writer.failed and identity==event_identity(event)
            and plugin.star_cls is instance and enabled_on_session(plugin,live_config(),identity[-1]))
        manager = getattr(getattr(runtime.lifecycle, "provider_manager", None), "llm_tools", None)
        draft_tools = getattr(proposal,"func_tool",None)
        tool_plan = command_tool_plan(draft_tools, manager, live_config, identity[-1])
        request = None if tool_plan is None else text_proposal(replace(proposal,func_tool=None) if draft_tools else proposal,event,model)
        evidence = getattr(onebot, "event_read_scopes", {}).get(event)
        def command_authorized():
            return (current() and bool(evidence) and evidence[0] == lease
                    and onebot.event_read_scopes.get(event) == evidence and read_limits()["commandSend"])

        def agent_current():
            return command_authorized() and not writer.attempted

        if (not model or request is None or not current() or writer.attempted or not runtime.connected
                or any(tool_plan) and not agent_current()):
            self.unserved += 1
            return False
        self.accepted += 1
        loop = asyncio.get_running_loop()
        # At most 2.1 seconds of callbacks pre-request, at most 17 seconds on
        # the one model request, and the command's already existing writer TTL.
        deadline = loop.time() + 2.1
        original = request.prompt
        event.clear_result()
        owner = {plugin.plugin_id: instance}
        slots = lambda phase: lane.take_snapshot(lane.handlers(config,phase,owner))
        try:
            async with asyncio.timeout(0.35):
                persona, _ = await resolve_voice(lane.persona_manager(),event)
        except Exception:
            persona = ""
        if persona:
            candidate = request_copy(request)
            candidate.system_prompt = "\n\n".join(filter(None,(persona, request.system_prompt)))
            if additions(candidate,original,allow_edits=True) is not None:
                request = candidate
        with readonly_hook(event):
            for phase in (REQUEST,BEGIN):
                for slot in slots(phase):
                    if not current() or event.is_stopped():
                        self.unserved += 1
                        return False
                    if loop.time()>=deadline:
                        break
                    old = checkpoint(event)
                    candidate = request_copy(request)
                    event.set_extra("provider_request",candidate)
                    try:
                        if phase is BEGIN:
                            initial = request_text_rows(request)
                            view = ContextWrapper(context=AstrAgentContext(runtime.lifecycle.star_context,event,
                                extra={"runner":"napatri-command","phase":"before-original-model"},send_to_user=False),
                                messages=[Message(**row) for row in initial])
                            await lane.invoke(slot,event,deadline,view)
                            if not read_begin_view(candidate,view,initial):
                                restore(event,old)
                                continue
                        else:
                            await lane.invoke(slot,event,deadline,candidate)
                    except Exception as error:
                        print("Native command model input hook:",type(error).__name__,flush=True)
                        restore(event,old)
                        continue
                    candidate_tools = candidate.func_tool
                    candidate.func_tool = None
                    if (candidate.model != model or candidate.session_id != request.session_id
                            or additions(candidate,original,allow_edits=True) is None):
                        restore(event,old)
                        continue
                    if candidate_tools is not None:
                        offered = command_tool_plan(candidate_tools, manager, live_config, identity[-1])
                        if offered is None or any(offered) and not agent_current():
                            restore(event,old)
                            continue
                        tool_plan = offered
                    request = candidate
            if not current() or event.is_stopped() or any(tool_plan) and not agent_current():
                self.unserved += 1
                return False
            resources, registered = tool_plan
            page_tools = tuple(name for name in resources if name in WEB_KEYS)
            file_tools = tuple(name for name in resources if name not in WEB_KEYS)
            source_urls = writer.public_sources if page_tools else ()
            if page_tools and not source_urls:
                self.unserved += 1
                return False
            tools_requested = bool(resources or registered)
            event.set_extra("provider_request",request)
            messages = request_text_rows(request)
            if request.extra_user_content_parts:
                messages[-1]["content"] = "\n\n".join([messages[-1]["content"],*(text_part(part) for part in request.extra_user_content_parts)])
            self.requested += 1
            agent, raw = None, None
            measured_usage = None

            def capture_usage(value):
                nonlocal measured_usage
                measured_usage = value

            prepared, stopping, registered_views = [], [], []
            try:
                async with asyncio.timeout(19 if tools_requested else 17):
                    if tools_requested:
                        view = ContextWrapper(context=AstrAgentContext(runtime.lifecycle.star_context,event,
                            extra={"runner":"napatri-scoped-command"},send_to_user=False),tool_call_timeout=8 if page_tools else 3)
                        selected = []
                        if file_tools:
                            scope = json.dumps([event.unified_msg_origin, str(event.get_sender_id())], ensure_ascii=False)
                            _, available = runtime.bind_artifact_tools(view, owner=plugin, scope_key=scope, authorized=agent_current)
                            selected.extend(available.get_tool(name) for name in file_tools)
                        if page_tools:
                            pages = runtime.bind_public_page_tools(view, owner=plugin, authorized=agent_current, names=page_tools,
                                                                   links=source_urls, config=config)
                            selected.extend(pages.tools)
                        if registered:
                            self.registered_runs += 1

                            async def capture(tool, source, result):
                                if not agent_current() or source is not event or not tool.current():
                                    return None
                                return await capture_entry_result(tool.owner, event, result, loop.time() + 3)

                            registered_views = [ScopedRegisteredTool(tool, view, agent_current, capture, prepared, stopping)
                                                for tool in registered]
                            selected.extend(registered_views)
                        kit = ToolSet(selected)

                        async def tool_hook(stage, tool, args, result):
                            phase = EventType.OnUsingLLMToolEvent if stage == "start" else EventType.OnLLMToolRespondEvent
                            until = loop.time() + 0.6
                            source_owner = tool.selection if isinstance(tool, ScopedRegisteredTool) else None
                            instances = {**owner, source_owner.owner.plugin_id: source_owner.instance} if source_owner else owner
                            hooks = lane.take_snapshot(lane.handlers(live_config(), phase, instances))
                            for slot in hooks:
                                if not agent_current() or loop.time() >= until or source_owner and not source_owner.current():
                                    break
                                before = checkpoint(event)
                                schema = FunctionTool(name=tool.name, description=tool.description, parameters=deepcopy(tool.parameters))
                                values = (schema, deepcopy(args)) if stage == "start" else (schema, deepcopy(args), deepcopy(result))
                                try:
                                    await lane.invoke(slot,event,until,*values)
                                except Exception:
                                    restore(event,before)
                                    continue

                        native = replace(request, contexts=messages[:-1], prompt=messages[-1]["content"], system_prompt="",
                                         extra_user_content_parts=[])
                        agent = await runtime.execute_scoped_agent(request=native, tools=kit, context=view,
                                                                  current=lambda: agent_current() and not event.is_stopped(), callback=tool_hook)
                        raw = response_text(agent.response,16000)
                        self.scoped_runs += 1
                    else:
                        # Probe the callable before submitting. Never retry a model
                        # request on TypeError: it may have already been sent.
                        rpc = runtime.request_text_once
                        try:
                            inspect.signature(rpc).bind(messages, on_usage=capture_usage)
                        except (TypeError, ValueError):
                            raw = await rpc(messages)
                        else:
                            raw = await rpc(messages, on_usage=capture_usage)
            except Exception as error:
                if not (stopping and agent_current()):
                    print("Native command model result:",type(error).__name__,flush=True)
            finally:
                self.registered_returns += sum(tool.returned for tool in registered_views)

            prepared_batches = None
            selected_owners = tuple({id(tool): tool for tool, _ in prepared}.values())
            if prepared:
                if (not agent_current() or event.is_stopped() and not stopping
                        or any(not tool.current() for tool in selected_owners)):
                    self.unserved += 1
                    return False
                # Permission may have changed while the model finished. Use
                # the exact SDK resource key again before releasing the result.
                async with asyncio.timeout(1.0):
                    for tool in selected_owners:
                        if await tool.manager._check_tool_permission(tool.name, view, tool.ref.key) is not None:
                            self.unserved += 1
                            return False
                prepared_batches = [batch for _, offer in prepared for batch in offer[0]]
                chain = [part for _, offer in prepared for part in offer[1]]
            else:
                if not raw or not current() or event.is_stopped():
                    self.unserved += 1
                    return False
                deadline = loop.time() + 1.4
                output = raw
                for slot in slots(RESPONSE):
                    if loop.time()>=deadline or not current() or event.is_stopped():
                        break
                    old = checkpoint(event)
                    response = model_response(output, usage=measured_usage)
                    try:
                        await lane.invoke(slot,event,deadline,response)
                    except Exception:
                        restore(event,old)
                        continue
                    if event.is_stopped():
                        break
                    text = response_text(response,16000)
                    if text is not None:
                        output = text
                    else:
                        restore(event,old)
                if not output.strip() or not current() or event.is_stopped():
                    self.unserved += 1
                    return False
                chain = [Plain(text=output)]
                for slot in slots(DECORATE):
                    if loop.time()>=deadline or not current() or event.is_stopped():
                        break
                    old = checkpoint(event)
                    event.set_result(MessageEventResult(chain=deepcopy(chain)))
                    try:
                        await lane.invoke(slot,event,deadline)
                    except Exception:
                        restore(event,old)
                        continue
                    chain = getattr(event.get_result(),"chain",None)
                    if not isinstance(chain,list) or not chain:
                        break

        if not chain or not current() or (event.is_stopped() and not stopping) or writer.attempted:
            self.unserved += 1
            return False
        try:
            if prepared_batches:
                await writer.send_prepared_original(prepared_batches, lambda: command_authorized() and all(tool.current() for tool in selected_owners))
            else:
                await writer.send_original(MessageEventResult(chain=chain))
        finally:
            event.clear_result()
        if not writer.confirmed or writer.confirmed!=writer.attempted:
            self.unserved += 1
            return False
        self.confirmed += 1
        self.registered_deliveries += int(bool(prepared_batches))
        # Model text and the actual chain/QQ receipts remain distinct; an
        # unknown or partial writer cannot call either terminal phase.
        deadline = loop.time() + 1.2
        with readonly_hook(event):
            completion = view = None
            if raw:
                completion = model_response(raw)
                view = ContextWrapper(context=AstrAgentContext(runtime.lifecycle.star_context,event,
                    extra={"runner":"napatri-scoped-command" if agent else "napatri-command","phase":"confirmed-delivery"},send_to_user=False),
                    messages=runner_history(agent.context) if agent else [Message(**row) for row in terminal_text_rows(request,raw)],
                    run_end_reason=agent.context.run_end_reason if agent else "completed")
            event.set_extra("napatri_confirmed_receipts",tuple(dict(row) for row in writer.proofs))
            try:
                for phase in ((DONE,SENT) if completion is not None else (SENT,)):
                    for slot in slots(phase):
                        if (loop.time()>=deadline or not current()
                                or tools_requested and not command_authorized()
                                or any(not tool.current() for tool in selected_owners)):
                            break
                        event.set_result(MessageEventResult(chain=deepcopy(chain)))
                        try:
                            await lane.invoke(slot,event,deadline,*((view,completion) if phase is DONE else ()))
                        except Exception as error:
                            print("Native command model delivery hook:",type(error).__name__,flush=True)
            finally:
                event.clear_result()
        return True
