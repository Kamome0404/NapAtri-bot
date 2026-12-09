# SPDX-License-Identifier: AGPL-3.0-or-later
import asyncio
import json
import unittest
from contextlib import nullcontext
from unittest.mock import patch

from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.core.message.components import Image, Plain
from astrbot.core.utils.session_waiter import USER_SESSIONS, session_waiter
from native_command_reply import COMMAND_MODEL_READONLY
from test_native_model_response import response_request
import test_native_rich_reply as rich_fixture


class MediaArrival(rich_fixture.MediaEvent):
    def get_messages(self):
        return self.message_obj.message


class MediaFollowups(unittest.IsolatedAsyncioTestCase):
    async def test_only_a_separately_admitted_nontransient_same_actor_media_continues_the_real_sdk_wait(self):
        armed=asyncio.Event()
        seen=[]
        original_id='20130'
        async def waiting(event):
            self.assertEqual(event.message_obj.message_id,original_id)
            @session_waiter(timeout=3,record_history_chains=True)
            async def after(controller, incoming):
                self.assertTrue(COMMAND_MODEL_READONLY.get())
                self.assertIsInstance(incoming.message_obj.message[0],Image)
                self.assertEqual(incoming.message_obj.message_id,'20132')
                self.assertEqual(len(controller.get_history_chains()),1)
                with self.assertRaises(ApiNotAvailable): await incoming.send(None)
                incoming.message_obj.message.clear()
                incoming.stopped=True
                seen.append(incoming.message_obj.message_id)
                controller.stop()
            asyncio.get_running_loop().call_soon(armed.set)
            await after(event)
        lane,event,body=rich_fixture.RichReplies.media_lane(self,waiting)
        events={'20130':event,'20131':MediaArrival('20131'),'20132':MediaArrival('20132')}
        async def fresh(envelope,kind,**kw): return events[envelope['packet']['message_id']]
        lane.runtime.onebot.plain_event.side_effect=fresh
        def native(mid, transient):
            return {**body,'nonce':mid[-1]*32,'transient':transient,
                    'native':{**body['native'],'packet':{**body['native']['packet'],'message_id':mid}}}
        # event_context normally belongs to the still-live original host. This
        # regression uses the actual SDK waiter/controller, not a fake callback API.
        with patch('plain_request_hooks.event_context',lambda _:nullcontext()), \
             patch('native_media_continuation.event_context',lambda _:nullcontext()), \
             patch('native_media_continuation.plugin_id_for_callback',return_value='fixture/native'):
            task=asyncio.create_task(lane.prepare(response_request(native('20130',False))))
            try:
                await asyncio.wait_for(armed.wait(),0.4)
                alien=rich_fixture.MediaEvent('30132')
                alien.get_sender_id=lambda:'different peer'
                self.assertFalse(await lane.media_continuations.offer(alien,socket=lane.runtime.onebot.socket,
                    deadline=asyncio.get_running_loop().time()+1,current=lambda:True))
                transient=json.loads((await lane.prepare(response_request(native('20131',True)))).text)
                self.assertNotEqual(transient['state'],'stopped')
                self.assertEqual(seen,[])
                follow=json.loads((await lane.prepare(response_request(native('20132',False)))).text)
                leader=json.loads((await asyncio.wait_for(task,1)).text)
                self.assertEqual(seen,['20132'])
                self.assertNotEqual(follow['state'],'stopped')
                self.assertEqual(leader['state'],'unchanged')
                self.assertFalse(events['20132'].is_stopped())
                self.assertIsInstance(events['20132'].message_obj.message[0],Image)
                self.assertIsNone(USER_SESSIONS.get(event.unified_msg_origin))
                self.assertEqual(lane.media_continuations.completed,1)
                self.assertEqual(lane.media_continuations.active,{})
            finally:
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task,return_exceptions=True)

    async def test_qualified_text_continues_current_media_wait_without_owning_reply(self):
        armed=asyncio.Event(); seen=[]
        async def waiting(event):
            @session_waiter(timeout=3)
            async def follow(control,incoming):
                self.assertTrue(COMMAND_MODEL_READONLY.get())
                with self.assertRaises(ApiNotAvailable): await incoming.send(None)
                seen.append((incoming.message_obj.message_id,incoming.get_messages()[0].text))
                control.stop()
            asyncio.get_running_loop().call_soon(armed.set)
            await follow(event)
        lane,anchor,body=rich_fixture.RichReplies.media_lane(self,waiting)
        self.assertTrue(callable(getattr(lane,'media_wait_text',None)))
        event=MediaArrival('20021');event.message_obj.message=[Plain(text='补充说明')]
        event.get_message_str=lambda:'补充说明'
        event._extras={}
        alien=MediaArrival('20022');alien.get_sender_id=lambda:'11100';alien.get_message_str=lambda:'不同的人'
        good='a'*32
        lease=body['native']['lease']
        read=body['native']['readScope']
        lane.runtime.onebot.event_read_scopes={anchor:(lease,read),event:(lease,'b'*32),alien:(lease,'b'*32)}
        async def fresh(envelope,_kind,**_kw):
            return {anchor.message_obj.message_id:anchor,'20021':event,'20022':alien}[envelope['packet']['message_id']]
        lane.runtime.onebot.plain_event.side_effect=fresh
        visible=body['native']['packet']
        native={'lease':lease,'readScope':'b'*32,'mixedTextScope':'c'*32,'packet':{**visible,'message_id':'20021'}}
        def req(*,mid='20021',tag=good):
            return response_request({'native':{**native,'packet':{**native['packet'],'message_id':mid}},
                'anchor':anchor.message_obj.message_id,'window':tag})
        with patch('plain_request_hooks.event_context',lambda _:nullcontext()), \
             patch('native_media_continuation.event_context',lambda _:nullcontext()), \
             patch('native_media_continuation.plugin_id_for_callback',return_value='fixture/native'):
            leader=asyncio.create_task(lane.prepare(response_request({**body,'transient':False,
                'native':{**body['native'],'mixedWindow':good}})))
            try:
                await asyncio.wait_for(armed.wait(),0.4)
                self.assertEqual((await lane.media_wait_text(req(mid='20022'))).status,409)
                self.assertEqual((await lane.media_wait_text(req(tag='e'*32))).status,409)
                self.assertEqual(seen,[])
                self.assertEqual((await lane.media_wait_text(req())).status,200)
                result=json.loads((await asyncio.wait_for(leader,1)).text)
                self.assertEqual(result['state'],'unchanged')
                self.assertEqual((await lane.media_wait_text(req())).status,409)
            finally:
                if not leader.done():
                    leader.cancel()
                    await asyncio.gather(leader,return_exceptions=True)
        self.assertEqual(seen,[('20021','补充说明')])
        self.assertEqual(lane.mixed_media_text,1)
        self.assertEqual(lane.media_continuations.completed,0)
        self.assertFalse(USER_SESSIONS)
        lane.runtime.ingress.retention_current.assert_any_await(lane.runtime.onebot.socket,lease,'c'*32,
            mixed_wait_text=['b'*32,'private','19746','19745','','20021','20130',good])

    async def test_new_global_waiter_outside_primary_callback_cannot_receive_the_source(self):
        from astrbot.core.utils.session_waiter import DefaultSessionFilter, SessionWaiter
        from native_media_continuation import MediaContinuations
        area=MediaContinuations();socket=object()
        leader=rich_fixture.MediaEvent('20133');follow=rich_fixture.MediaEvent('20134')
        ready=asyncio.Event();arrived=[]
        session=SessionWaiter(DefaultSessionFilter(),leader.unified_msg_origin,False)
        async def handler(controller,event): arrived.append(event)
        async def foreign():
            asyncio.get_running_loop().call_soon(ready.set)
            return await session.register_wait(handler,3)
        clock=asyncio.get_running_loop()
        task=asyncio.create_task(foreign())
        try:
            await asyncio.wait_for(ready.wait(),0.3)
            with area.open(leader,socket=socket,owner='fixture/native',deadline=clock.time()+1,current=lambda:True):
                self.assertFalse(await area.offer(follow,socket=socket,deadline=clock.time()+1,current=lambda:True))
            self.assertEqual(arrived,[])
        finally:
            task.cancel()
            await asyncio.gather(task,return_exceptions=True)
