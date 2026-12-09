# SPDX-License-Identifier: AGPL-3.0-or-later
"""The actual SDK adapter and writer contract, with no live platform actions."""
import contextvars
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from aiocqhttp.exceptions import ActionFailed, ApiNotAvailable
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageEventResult
from astrbot.api.platform import AstrBotMessage, MessageMember, MessageType, PlatformMetadata
from astrbot.core.platform.astr_message_event import AstrMessageEvent, current_message_event, event_context
from astrbot.core.utils.plugin_scope import plugin_scope
from native_command_reply import COMMAND_MODEL_READONLY, CommandReplySink
from native_group_management import PROTOCOL, ManagementDenied, action_params, registered_tool_actor
from native_onebot import NativeOneBotBinding, VerifiedOneBotApi
from native_runtime import NativeRuntime


class FixtureEvent(SimpleNamespace):
    __hash__ = object.__hash__
    __eq__ = object.__eq__


class NativeModeration(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.event = FixtureEvent(unified_msg_origin='fixture:GroupMessage:11004',
            message_obj=SimpleNamespace(message_id='11005', raw_message={'message_type':'group', 'group_id':'11004'}),
            _has_send_oper=False)
        self.sent = []
        async def outbound(sequence, action, params):
            self.sent.append((sequence, action, params))
            return {'action':action,'retcode':0,'result':None} if action.startswith('set_group_') else {'message_id':'11301'}
        self.poster = AsyncMock(side_effect=outbound)
        self.writer = CommandReplySink(self.event, self.poster, None, management_authority=lambda: True)
        self.binding = SimpleNamespace(lease='original', group_management_ready=True, command_replies={self.event:self.writer})
        self.api = VerifiedOneBotApi(self.binding, 'original', '11001')
        self.args = {'group_id':'11004','user_id':'11002'}
        self.event_token = current_message_event.set(self.event)
        self.addCleanup(current_message_event.reset, self.event_token)

    async def test_group_action_returns_original_no_data_and_preserves_normal_reply(self):
        result = await self.api.call_action('set_group_ban', **self.args, duration=0)
        self.assertIsNone(result)
        self.assertFalse(self.event._has_send_oper)
        self.assertEqual((self.writer.attempted,self.writer.confirmed,self.writer.proofs),(0,0,[]))
        await self.writer.send_original(MessageEventResult(chain=[Plain(text='original command result')]))
        self.assertEqual([(row[0],row[1]) for row in self.sent],[(1,'set_group_ban'),(2,'send_msg')])
        self.assertEqual(self.sent[0][2],{**self.args,'duration':0})
        self.assertEqual(self.writer.proofs[0]['id'],'11301')

    async def test_unknown_ack_stops_same_ticket_but_explicit_denial_does_not_fake_a_receipt(self):
        self.poster.side_effect=ManagementDenied('original roles did not authorize')
        with self.assertRaises(ManagementDenied):
            await self.api.call_action('set_group_kick', **self.args)
        self.assertFalse(self.writer.failed)
        self.poster.side_effect=ActionFailed({'retcode':100,'message':'explicit platform rejection'})
        with self.assertRaises(ActionFailed) as error:
            await self.api.call_action('set_group_whole_ban',group_id=self.args['group_id'],enable=False)
        self.assertEqual(error.exception.retcode,100)
        self.assertFalse(self.writer.failed)
        self.poster.side_effect=None
        self.poster.return_value={'message_id':'11321'}
        with self.assertRaises(ApiNotAvailable):
            await self.api.call_action('set_group_kick', **self.args)
        self.assertTrue(self.writer.failed)
        with self.assertRaises(ApiNotAvailable):
            await self.api.call_action('set_group_kick', **self.args)
        self.assertEqual(self.poster.await_count,3)
        self.assertEqual(self.writer.proofs,[])

    async def test_observation_and_expired_agent_actor_have_no_command_permission(self):
        token = COMMAND_MODEL_READONLY.set(True)
        try:
            with self.assertRaises(ApiNotAvailable):
                await self.api.call_action('set_group_kick', **self.args)
            with registered_tool_actor(self.event, lambda: True):
                captured=contextvars.copy_context()
                await self.api.call_action('set_group_kick', **self.args)
            # A copied context can retain the context variable but not its
            # live capability. The SDK call below rechecks it.
            import asyncio
            with self.assertRaises(ApiNotAvailable):
                await asyncio.create_task(self.api.call_action('set_group_kick', **self.args), context=captured)
        finally:
            COMMAND_MODEL_READONLY.reset(token)
        self.binding.group_management_ready=False
        with self.assertRaises(ApiNotAvailable):
            await self.api.call_action('set_group_kick', **self.args)
        self.assertEqual(self.poster.await_count,1)

    async def test_actual_sdk_event_context_and_plugin_identity_bind_the_existing_writer(self):
        cfg={"plugin_set":["*"]}
        packet={'message_type':'group','self_id':'11001','user_id':'11002','group_id':'11004','message_id':'11005'}
        message=AstrBotMessage();message.type=MessageType.GROUP_MESSAGE;message.group_id=packet['group_id']
        message.self_id=packet['self_id'];message.sender=MessageMember(packet['user_id'],'fixture');message.message_id=packet['message_id']
        message.raw_message=packet;message.message=[]
        event=AstrMessageEvent('/fixture',message,PlatformMetadata('aiocqhttp','fixture','registered-fixture'),packet['group_id'])
        owner=SimpleNamespace(name='fixture',root_dir_name='fixture',plugin_id='owner/fixture',star_cls=object(),
                              activated=True,reserved=False,support_platforms=['aiocqhttp'])
        frames=[]
        async def send(frame):
            frames.append(frame)
            binding.command_pending[frame['id']].set_result({'state':'confirmed','data':{'action':frame['action'],'retcode':0,'result':{}}})
        socket=SimpleNamespace(send_json=send)
        lifecycle=SimpleNamespace(astrbot_config_mgr=SimpleNamespace(get_conf=lambda _:cfg))
        binding=NativeOneBotBinding(SimpleNamespace(socket=socket,connected=True,lifecycle=lifecycle,
            descriptor={'account':packet['self_id'],'commandManagementProtocol':PROTOCOL}))
        binding.socket,binding.lease,binding.verified=socket,'f'*32,True
        binding.platform_is_ready=lambda s,l:binding.current(s,l) and binding.verified
        writer=binding.open_command_reply(event,{'lease':binding.lease,'replyTicket':'e'*32,'packet':packet},component_root='.',plugin=owner)
        self.assertIsNotNone(writer)
        adapter=VerifiedOneBotApi(binding,binding.lease,packet['self_id'])
        with event_context(event),plugin_scope(owner.plugin_id):
            self.assertEqual(await adapter.call_action('set_group_kick',**self.args),{})
            cfg['disabled_plugins']=[owner.name]
            with self.assertRaises(ManagementDenied):
                await adapter.call_action('set_group_kick',**self.args)
        self.assertEqual(len(frames),1)
        self.assertEqual((binding.group_management_receipts,binding.confirmed_sends),(1,0))
        self.assertEqual(writer.proofs,[])

    def test_native_shape_and_older_peer_negotiation(self):
        self.assertEqual(action_params('set_group_whole_ban',{'group_id':11004}),{'group_id':'11004','enable':True})
        for args in ({**self.args,'duration':True},{**self.args,'duration':-1},{**self.args,'peer':'11003'}):
            self.assertIsNone(action_params('set_group_ban',args))
        old={'kind':'hello','protocol':'napatri-runtime-v1','role':'fixture','account':'11001','model':'configured'}
        self.assertIsNone(NativeRuntime.valid_descriptor(old)['commandManagementProtocol'])
        self.assertEqual(NativeRuntime.valid_descriptor({**old,'commandManagementProtocol':PROTOCOL})['commandManagementProtocol'],PROTOCOL)
