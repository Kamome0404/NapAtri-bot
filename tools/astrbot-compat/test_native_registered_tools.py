# SPDX-License-Identifier: AGPL-3.0-or-later
"""Installed SDK registration/permission and the original bridge writer contract."""
import unittest
from functools import partial
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.core.agent.tool import FunctionTool, ToolSet
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageEventResult
from astrbot.core.provider.entities import LLMResponse, ProviderRequest
from astrbot.core.provider.func_tool_manager import FunctionToolManager
from astrbot.core.star.star import star_map
from astrbot.core.star.star_handler import EventType
from astrbot.core.utils.plugin_scope import current_plugin_id
from native_scoped_agent import run_scoped_agent
import test_native_command_model as command_fixture

MODULE = "data.plugins.fixture_contract.main"


class RegisteredCommands(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        command_fixture.CommandModelTests.setUp(self)
        self.owner.root_dir_name = "fixture_contract"
        self.event.stop_event = lambda: setattr(self.event, "stopped", True)
        self.runtime.onebot.event_read_scopes = {self.event: ("fixture", "original-source-proof")}
        self.manager = FunctionToolManager()
        self.runtime.lifecycle.provider_manager = SimpleNamespace(llm_tools=self.manager)
        self.patch_live = patch.dict(star_map, {MODULE: self.owner})
        self.patch_live.start()
        self.addCleanup(self.patch_live.stop)
        runtime_context = patch('native_command_model.AstrAgentContext', lambda _ctx, event, **values: SimpleNamespace(event=event, **values))
        runtime_context.start()
        self.addCleanup(runtime_context.stop)
        p = patch('native_command_model.read_limits', return_value={'commandSend': True})
        p.start()
        self.addCleanup(p.stop)
        # The real SDK checks the session role from its event. Use its real
        # permission code but keep this regression out of the production DB.
        legacy = patch('astrbot.core.provider.func_tool_manager.legacy_setting', new_callable=AsyncMock, return_value={})
        self.legacy_permission = legacy.start()
        self.addCleanup(legacy.stop)
        prefs = patch('astrbot.core.provider.func_tool_manager.sp.get_async', new_callable=AsyncMock, return_value={})
        self.permissions = prefs.start()
        self.addCleanup(prefs.stop)
        self.event.is_admin = lambda: self.event.role == 'admin'
        self.frames_from_model = []
        self.event._temporary_local_files = []

    def registered(self, callback, *, name="native_unlisted_tool", active=True):
        self.manager.add_func(name, [{'name': 'topic', 'type': 'string'}], 'Registered native tool', partial(callback, self.owner.star_cls))
        tool = self.manager.get_func(name)
        tool.handler_module_path = MODULE
        tool.active = active
        return tool

    def use_agent(self, tool, *, fail_second=False):
        async def prepare(**kwargs):
            return {'model': 'configured', 'messages': kwargs['contexts']}, None

        async def query(payload, supplied, *, request_max_retries):
            self.frames_from_model.append(payload['messages'])
            self.assertEqual(request_max_retries, 1)
            if len(self.frames_from_model) == 1:
                self.assertIsNot(supplied.get_tool(tool.name), tool)
                return LLMResponse(role='assistant', tools_call_name=[tool.name], tools_call_args=[{'topic': 'request'}], tools_call_ids=['native_sdk_call'])
            if fail_second:
                raise RuntimeError('unconfirmed upstream continuation')
            return LLMResponse(role='assistant', completion_text='single model reply')

        provider = SimpleNamespace(get_model=lambda: 'configured', provider_config={'id': 'napatri-chat'},
                                   _prepare_chat_payload=prepare, _query=query)
        async def execute(*, request, **kwargs):
            return await run_scoped_agent(provider=provider, original=request, **kwargs)
        self.runtime.execute_scoped_agent = execute

    async def test_explicit_original_registry_wrapper_feeds_text_to_model_and_sends_once(self):
        seen, hooks = [], []
        async def native(_instance, event, topic):
            seen.append((topic, current_plugin_id.get(), event is self.event))
            return 'real registered handler result'
        async def after(event):
            hooks.append(event.get_result().chain[0].text)
        raw = self.registered(native)
        guarded = self.manager.get_full_tool_set().get_tool(raw.name)
        self.use_agent(raw)
        command_fixture.CommandModelTests.add(self, EventType.OnAfterMessageSentEvent, after)
        proposal = ProviderRequest(prompt='Run this selected tool', func_tool=ToolSet([guarded]))
        self.assertTrue(await self.runner.execute(self.event, self.writer, self.owner, proposal))
        self.assertEqual(seen, [('request', self.owner.plugin_id, True)])
        self.assertIn('real registered handler result', str(self.frames_from_model[-1]))
        self.permissions.assert_awaited_once()
        self.assertEqual(hooks, ['single model reply'])
        self.assertEqual(len(self.frames), 1)
        self.runtime.request_text_once.assert_not_awaited()

    async def test_native_result_owns_the_real_writer_even_when_model_continuation_fails(self):
        sent_phases = []
        async def native(_instance, _event, topic):
            yield MessageEventResult(chain=[Plain(text='typed result: ' + topic)])
        async def sent(event):
            sent_phases.append(event.get_result().chain[0].text)
        async def done(*_args):
            self.fail('No completed model draft exists')
        raw = self.registered(native)
        self.use_agent(raw, fail_second=True)
        command_fixture.CommandModelTests.add(self, EventType.OnAfterMessageSentEvent, sent)
        command_fixture.CommandModelTests.add(self, EventType.OnAgentDoneEvent, done)
        self.assertTrue(await self.runner.execute(self.event, self.writer, self.owner,
                        ProviderRequest(prompt='Explicit native return', func_tool=ToolSet([raw]))))
        self.assertEqual(len(self.frames), 1)
        self.assertEqual(self.frames[0][2]['message'], [{'type': 'text', 'data': {'text': 'typed result: request'}}])
        self.assertEqual(sent_phases, ['typed result: request'])
        self.assertIsNone(self.event.get_result())

    async def test_standard_event_send_and_stop_adopt_the_original_reply_not_an_extra_model(self):
        seen, deferred = [], []
        async def native(_instance, event, topic):
            deferred.append(event.send)
            await event.send(MessageEventResult(chain=[Plain(text='same session ' + topic)]))
            self.assertEqual(self.frames, [])
            event.stop_event()
        async def request(_event, proposal):
            proposal.func_tool = ToolSet([raw])
        raw = self.registered(native)
        self.use_agent(raw)
        command_fixture.CommandModelTests.add(self, EventType.OnLLMRequestEvent, request)
        async def sent(event):
            seen.append(event.get_result().chain[0].text)
        command_fixture.CommandModelTests.add(self, EventType.OnAfterMessageSentEvent, sent)
        self.assertTrue(await self.runner.execute(self.event, self.writer, self.owner, ProviderRequest(prompt='on-request offer')))
        self.assertEqual(seen, ['same session request'])
        self.assertEqual(len(self.frames_from_model), 1)
        self.assertEqual(len(self.frames), 1)
        with self.assertRaises(ApiNotAvailable):
            await deferred[0](MessageEventResult(chain=[Plain(text='stale callback')]))
        self.assertEqual(len(self.frames), 1)

    async def test_registration_revocation_prevents_release_of_prepared_output(self):
        async def native(_instance, _event, topic):
            yield MessageEventResult(chain=[Plain(text=topic)])
        raw = self.registered(native)
        self.use_agent(raw)
        async def invalidate(*_args):
            raw.active = False
        command_fixture.CommandModelTests.add(self, EventType.OnLLMToolRespondEvent, invalidate)
        self.assertFalse(await self.runner.execute(self.event, self.writer, self.owner,
                         ProviderRequest(prompt='tool will be stopped', func_tool=ToolSet([raw]))))
        self.assertEqual(self.frames, [])

    async def test_same_name_does_not_bypass_registry_or_original_tool_permission(self):
        native = AsyncMock(return_value='should not run')
        raw = self.registered(native)
        self.use_agent(raw)
        impostor = FunctionTool(raw.name, raw.description, raw.parameters, handler=native, handler_module_path=MODULE)
        self.assertFalse(await self.runner.execute(self.event, self.writer, self.owner,
                         ProviderRequest(prompt='same name', func_tool=ToolSet([impostor]))))
        self.assertEqual(self.frames_from_model, [])
        self.permissions.return_value = {'permission': 'admin'}
        await self.runner.execute(self.event, self.writer, self.owner,
                                  ProviderRequest(prompt='requested registry', func_tool=ToolSet([raw])))
        native.assert_not_awaited()
        self.assertIn('did not authorize', str(self.frames_from_model[-1]))
        self.assertNotIn(self.event.get_sender_id(), str(self.frames_from_model[-1]))
