# SPDX-License-Identifier: AGPL-3.0-or-later
import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageChain
from astrbot.core.platform.astr_message_event import current_message_event
from astrbot.core.platform.message_session import MessageSession
from astrbot.core.utils.plugin_scope import plugin_scope
from native_ingress import NativeIngress
from native_session_send import ConfiguredSessionDelivery, NoticeReply, PROTOCOL


class NoticeSendTests(unittest.IsolatedAsyncioTestCase):
    async def test_sdk_notice_owns_only_its_origin_and_one_receipted_attempt(self):
        origin='fixture:GroupMessage:12001'
        e=SimpleNamespace(session=MessageSession.from_str(origin),unified_msg_origin=origin,_execution_active=True)
        frames=[]
        async def send_json(frame):
            frames.append(frame)
            port.receive({'id':frame['id'],'result':{'state':'confirmed','receipts':[{'message_id':'70021'}]}})
        qq=SimpleNamespace(send_json=send_json)
        runtime=SimpleNamespace(descriptor={'configuredSessionProtocol':PROTOCOL},
            lifecycle=SimpleNamespace(astrbot_config_mgr=SimpleNamespace(get_conf=lambda _: {'plugin_set':['*']})))
        onebot=SimpleNamespace(runtime=runtime,socket=qq,lease='only-lease',platform_is_ready=lambda s,k:s is qq and k=='only-lease')
        port=runtime.session_delivery=ConfiguredSessionDelivery(onebot)
        notice=NoticeReply(onebot,e,qq,'only-lease','f'*32)
        owner=SimpleNamespace(name='unlisted_notice_plugin',plugin_id='fixture/notice',root_dir_name='fixture-notice',activated=True,
            reserved=False,star_cls=SimpleNamespace(),support_platforms=[])
        token=current_message_event.set(e)
        try:
            with plugin_scope(owner.plugin_id), patch('astrbot.core.star.star.star_registry',[owner]):
                with self.assertRaises(ApiNotAvailable):
                    await notice.send(MessageChain(chain=[Plain(text='must be inside callback')]))
                with notice.callback(owner.plugin_id):
                    with self.assertRaises(ApiNotAvailable):
                        await notice.send_action('send_group_msg',{'group_id':'19999','message':'wrong destination'})
                    ack=await notice.send_action('send_group_msg',{'group_id':'12001','message':'typed fixture','auto_escape':True})
                    self.assertEqual(ack,{'message_id':'70021'})
                    with self.assertRaises(ApiNotAvailable):
                        await notice.send(MessageChain(chain=[Plain(text='duplicate')]))
        finally:
            current_message_event.reset(token)
        self.assertEqual(len(frames),1)
        self.assertEqual(frames[0]['body']['noticeScope'],'f'*32)
        self.assertEqual(frames[0]['body']['peer'],'12001')
        self.assertEqual(port.notices_confirmed,1)
        self.assertTrue(e._has_send_oper)

    async def test_recall_never_gets_the_writable_notice_path_even_for_a_forged_flag(self):
        event=SimpleNamespace(unified_msg_origin='fixture:GroupMessage:12001')
        onebot=SimpleNamespace(current=lambda *_:True, notice_event=AsyncMock(return_value=event))
        ingress=NativeIngress(SimpleNamespace(onebot=onebot))
        ingress.notify=AsyncMock()
        ingress.observe=AsyncMock()
        socket=object()
        recall={'packet':{'post_type':'notice','notice_type':'group_recall','message_id':80321,'user_id':12002},
                'noticeObservation':True,'observerGrant':True,'noticeSession':True}
        await ingress.dispatch(socket,'lease','notice-id',recall,'notice')
        await asyncio.gather(*ingress.observer_tasks)
        ingress.observe.assert_awaited_once_with(socket,'lease','notice-id',event,'notice')


if __name__=='__main__':
    unittest.main()
