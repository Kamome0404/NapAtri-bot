# SPDX-License-Identifier: AGPL-3.0-or-later
"""One native command ProviderRequest on the admitted command's own lane."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from copy import deepcopy

from astrbot.core.agent.message import Message
from astrbot.core.agent.run_context import ContextWrapper
from astrbot.core.astr_agent_runtime.context import AstrAgentContext
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageEventResult
from native_command_reply import COMMAND_MODEL_READONLY
from native_hook_registry import enabled_on_session
from native_model_response import model_response, response_text
from native_selected_persona import resolve_voice
from native_terminal_context import request_text_rows, terminal_text_rows
from plain_request_hooks import (BEGIN, DECORATE, DONE, REQUEST, RESPONSE, SENT, additions, checkpoint,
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


class NativeCommandModel:
    def __init__(self, runtime):
        self.runtime = runtime
        self.accepted = self.requested = self.confirmed = self.unserved = 0

    def status(self):
        return {"protocol": "napatri-native-command-model-v1", "accepted": self.accepted,
                "requested": self.requested, "confirmed": self.confirmed, "unserved": self.unserved}

    async def execute(self, event, writer, plugin, proposal):
        runtime, lane = self.runtime, self.runtime.plain_request
        onebot, socket, lease = runtime.onebot, runtime.onebot.socket, runtime.onebot.lease
        model, identity, instance = (runtime.descriptor or {}).get("model"), event_identity(event), plugin.star_cls
        config = runtime.lifecycle.astrbot_config_mgr.get_conf(event.unified_msg_origin)
        current = lambda: (onebot.platform_is_ready(socket,lease) and onebot.command_replies.get(event) is writer
            and writer.active and not writer.failed and identity==event_identity(event)
            and plugin.star_cls is instance and enabled_on_session(plugin,config))
        request = text_proposal(proposal,event,model)
        if not model or request is None or not current() or writer.attempted or not runtime.connected:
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
                    if (candidate.model != model or candidate.session_id != request.session_id
                            or additions(candidate,original,allow_edits=True) is None):
                        restore(event,old)
                        continue
                    request = candidate
            if not current() or event.is_stopped():
                self.unserved += 1
                return False
            event.set_extra("provider_request",request)
            messages = request_text_rows(request)
            if request.extra_user_content_parts:
                messages[-1]["content"] = "\n\n".join([messages[-1]["content"],*(text_part(part) for part in request.extra_user_content_parts)])
            self.requested += 1
            try:
                async with asyncio.timeout(17):
                    raw = await runtime.request_text_once(messages)
            except Exception as error:
                print("Native command model result:",type(error).__name__,flush=True)
                raw = None
            if not raw or not current() or event.is_stopped():
                self.unserved += 1
                return False
            deadline = loop.time() + 1.4
            output = raw
            for slot in slots(RESPONSE):
                if loop.time()>=deadline or not current() or event.is_stopped():
                    break
                old = checkpoint(event)
                response = model_response(output)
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
        if not chain or not current() or event.is_stopped() or writer.attempted:
            self.unserved += 1
            return False
        try:
            await writer.send_original(MessageEventResult(chain=chain))
        finally:
            event.clear_result()
        if not writer.confirmed or writer.confirmed!=writer.attempted:
            self.unserved += 1
            return False
        self.confirmed += 1
        # Model text and the actual chain/QQ receipts remain distinct; an
        # unknown or partial writer cannot call either terminal phase.
        deadline = loop.time() + 1.2
        with readonly_hook(event):
            completion = model_response(raw)
            view = ContextWrapper(context=AstrAgentContext(runtime.lifecycle.star_context,event,
                extra={"runner":"napatri-command","phase":"confirmed-delivery"},send_to_user=False),
                messages=[Message(**row) for row in terminal_text_rows(request,raw)],run_end_reason="completed")
            event.set_extra("napatri_confirmed_receipts",tuple(dict(row) for row in writer.proofs))
            try:
                for phase in (DONE,SENT):
                    for slot in slots(phase):
                        if loop.time()>=deadline or not current():
                            break
                        event.set_result(MessageEventResult(chain=deepcopy(chain)))
                        try:
                            await lane.invoke(slot,event,deadline,*((view,completion) if phase is DONE else ()))
                        except Exception as error:
                            print("Native command model delivery hook:",type(error).__name__,flush=True)
            finally:
                event.clear_result()
        return True
