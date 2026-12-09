# SPDX-License-Identifier: AGPL-3.0-or-later
"""Single forwarding is a native command action, not fabricated delivery."""
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.api.platform import AstrBotMessage, MessageMember, MessageType, PlatformMetadata
from astrbot.core.platform.astr_message_event import AstrMessageEvent, event_context
from astrbot.core.utils.plugin_scope import plugin_scope
from native_command_reply import COMMAND_MODEL_READONLY, SINGLE_FORWARD_PROTOCOL, UnsupportedCommandReply
from native_onebot import NativeOneBotBinding, VerifiedOneBotApi
from native_runtime import NativeRuntime


class OriginalForward(unittest.IsolatedAsyncioTestCase):
    async def test_live_sdk_writer_distinguishes_action_ack_from_confirmed_message(self):
        pkt={'message_type':'group','group_id':'12347','self_id':'12345','user_id':'12346','message_id':'34561'}
        msg=AstrBotMessage();msg.type=MessageType.GROUP_MESSAGE;msg.group_id=pkt['group_id']
        msg.self_id=pkt['self_id'];msg.sender=MessageMember(pkt['user_id'],'fixture');msg.message_id=pkt['message_id']
        msg.raw_message=pkt;msg.message=[]
        event=AstrMessageEvent('/fixture',msg,PlatformMetadata('aiocqhttp','fixture','fixture-id'),pkt['group_id'])
        cfg={'plugin_set':['*']}
        owner=SimpleNamespace(name='unlisted',plugin_id='fixture/forward',root_dir_name='fixture',star_cls=object(),
                              activated=True,reserved=False,support_platforms=['aiocqhttp'])
        frames=[]
        replies=[{'state':'acknowledged'},{'state':'confirmed','data':{'message_id':'34563'}}, {'state':'unconfirmed'}]
        async def send(frame):
            frames.append(frame)
            binding.command_pending[frame['id']].set_result(replies.pop(0))
        socket=SimpleNamespace(send_json=send)
        runtime=SimpleNamespace(connected=True,socket=socket,descriptor={'account':'12345','singleForwardProtocol':SINGLE_FORWARD_PROTOCOL},
            lifecycle=SimpleNamespace(astrbot_config_mgr=SimpleNamespace(get_conf=lambda _:cfg)))
        binding=NativeOneBotBinding(runtime)
        binding.socket,binding.lease,binding.verified=socket,'a'*32,True
        binding.platform_is_ready=lambda s,l:binding.verified and binding.current(s,l)
        scope='b'*32
        event_envelope={'lease':binding.lease,'readScope':scope,'replyTicket':'c'*32,'packet':pkt}
        writer=binding.open_command_reply(event,event_envelope,component_root='.',plugin=owner)
        api=VerifiedOneBotApi(binding,binding.lease,'12345')
        async def forward(mid='-34560',group='12347'):
            return await api.call_action('forward_group_single_msg',group_id=group,message_id=mid)
        with patch('native_onebot.read_limits',return_value={'commandSend':True}),event_context(event),plugin_scope(owner.plugin_id):
            with self.assertRaises(UnsupportedCommandReply):
                await forward()  # No source read scope attached to the original event.
            binding.bind_event_read(event,event_envelope)
            with self.assertRaises(UnsupportedCommandReply):
                await forward(group='12348')
            guard=COMMAND_MODEL_READONLY.set(True)
            try:
                with self.assertRaises(ApiNotAvailable): await forward()
            finally:
                COMMAND_MODEL_READONLY.reset(guard)
            self.assertIsNone(await forward())
            self.assertFalse(event._has_send_oper)
            self.assertEqual((writer.confirmed,writer.proofs,binding.single_forward_acks),(0,[],1))
            self.assertEqual(await forward('-34559'),{'message_id':'34563'})
            self.assertEqual(binding.single_forward_acks,2)
            self.assertEqual(binding.single_forward_receipts,1)
            self.assertEqual(writer.proofs[0]['id'],'34563')
            with self.assertRaises(ApiNotAvailable): await forward('-34558')
            with self.assertRaises(UnsupportedCommandReply): await forward('-34558')
        self.assertEqual([row['sequence'] for row in frames],[1,2,3])
        self.assertEqual([row['params']['message_id'] for row in frames],['-34560','-34559','-34558'])
        self.assertEqual((binding.confirmed_sends,binding.forward_receipts,binding.single_forward_receipts),(1,0,1))

    def test_legacy_runtime_does_not_negotiate_the_optional_extension(self):
        hello={'kind':'hello','protocol':'napatri-runtime-v1','role':'fixture','account':'12345','model':'configured'}
        self.assertIsNone(NativeRuntime.valid_descriptor(hello)['singleForwardProtocol'])
        self.assertEqual(NativeRuntime.valid_descriptor({**hello,'singleForwardProtocol':SINGLE_FORWARD_PROTOCOL})['singleForwardProtocol'],SINGLE_FORWARD_PROTOCOL)
