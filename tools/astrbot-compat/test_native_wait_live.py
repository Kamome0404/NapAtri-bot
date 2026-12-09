# SPDX-License-Identifier: AGPL-3.0-or-later
"""Live wait protocol with an unlisted SDK registration, not a QQ simulator."""
import asyncio
import json
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from astrbot.core.message.components import Image, Plain
from astrbot.core.utils.session_waiter import USER_SESSIONS, session_waiter
from native_command_reply import COMMAND_MODEL_READONLY
from native_media_continuation import MediaContinuations

from astrbot.core.star.star_handler import EventType
from native_wait_hooks import NativeTextWindow, WAIT, REQUEST


def request(body):
    return SimpleNamespace(json=AsyncMock(return_value=body))


def member(mid, *, peer="12701", group="12702"):
    return {"lease": "1" * 32, "waitScope": f"{int(mid):032x}", "packet": {
        "message_id": mid, "message_type": "group", "self_id": "12700", "user_id": peer, "group_id": group,
        "message": [{"type": "text", "data": {"text": f"text {mid}"}}],
    }}


class Event:
    def __init__(self, raw):
        self.raw = raw
        self.unified_msg_origin = "onebot:GroupMessage:" + raw["group_id"]
        self.message_obj = SimpleNamespace(message_id=raw["message_id"],message=[Plain(text=raw['message'][0]['data']['text'])])
        self.role = "member"
        self.extra = {}

    def get_self_id(self): return self.raw["self_id"]
    def get_sender_id(self): return self.raw["user_id"]
    def get_group_id(self): return self.raw["group_id"]
    def get_message_type(self): return self.raw["message_type"]
    def get_platform_name(self): return "aiocqhttp"
    def get_messages(self): return self.message_obj.message
    def get_extra(self, key=None, default=None): return self.extra if key is None else self.extra.get(key,default)
    def get_message_str(self): return self.message_obj.message[0].text if self.message_obj.message and isinstance(self.message_obj.message[0],Plain) else ""
    def set_extra(self, key, value): self.extra[key] = value
    def is_stopped(self): return False
    def get_result(self): return None


class LiveWaitTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.socket = object()
        self.lease = "1" * 32
        self.nonce = "2" * 32
        self.opened = asyncio.Event()
        self.closed = asyncio.Event()
        self.ordered = []
        self.probe = AsyncMock(return_value=True)

        async def native(envelope, _kind):
            return Event(envelope["packet"])

        runtime = SimpleNamespace(onebot=SimpleNamespace(socket=self.socket,
            platform_is_ready=lambda s, lease: s is self.socket and lease == self.lease,
            plain_event=native), ingress=SimpleNamespace(retention_current=self.probe),
            descriptor={"account": "12700", "model": "test"},
            plain_request=SimpleNamespace(message_scope=lambda e:nullcontext({}),
                take_snapshot=lambda rows:tuple((h,p,p.star_cls) for h,p in rows)))
        self.window = NativeTextWindow(runtime)
        owner = SimpleNamespace(name="unlisted_community_registration", plugin_id="fixture/unlisted", star_cls=object())
        hooks = {kind: (SimpleNamespace(event_type=kind), owner) for kind in (WAIT, REQUEST, EventType.AdapterMessageEvent)}
        self.window.hooks = lambda _config, kind, *_: [hooks[kind]] if kind in hooks else []

        async def call(slot, event, *args, **_):
            phase = slot[0].event_type
            mid = event.message_obj.message_id
            self.ordered.append((phase, mid))
            if phase is WAIT:
                self.opened.set()
                await self.closed.wait()
            elif phase is EventType.AdapterMessageEvent and mid != "20001":
                self.closed.set()
            elif phase is REQUEST:
                args[0].system_prompt = "final admitted batch"
            return True

        self.window.call = call

    async def open(self):
        task = asyncio.create_task(self.window.prepare(request({"nonce": self.nonce, "members": [member("20001")], "liveFollowups": True})))
        self.addAsyncCleanup(self.finish_task, task)
        await asyncio.wait_for(self.opened.wait(), timeout=1)
        return task

    @staticmethod
    async def finish_task(task):
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def follow(self, source, position=1):
        return await self.window.append(request({"nonce": self.nonce,"lease": self.lease,"position": position,"member": source}))

    async def test_wait_accepts_fresh_same_source_once_and_names_the_final_members(self):
        task = await self.open()
        self.assertEqual((await self.follow(member("20002",peer="12703"))).status,409)
        self.assertEqual((await self.follow(member("20002",group="12703"))).status,409)
        self.assertEqual((await self.follow(member("20002"),position=2)).status,409)
        self.assertEqual(self.probe.await_count,1)
        joined = await self.follow(member("20002"))
        self.assertEqual(json.loads(joined.text),{"ok":True,"id":"20002","position":1})
        self.assertEqual((await self.follow(member("20002"))).status,409)
        result = json.loads((await asyncio.wait_for(task,1)).text)
        self.assertEqual(result["state"],"ready")
        self.assertEqual(result["memberIds"],["20001","20002"])
        self.assertEqual(result["patch"]["system"],"final admitted batch")
        self.assertIn((EventType.AdapterMessageEvent,"20002"),self.ordered)
        self.assertEqual(self.window.live_appended,1)
        self.assertFalse(self.window.cohorts)
        self.window.drop_ticket(result["ticket"])

    async def test_awaited_original_sdk_waiter_gets_separate_current_followups_without_reentering_wait(self):
        lane=self.window.runtime.plain_request
        lane.media_continuations=MediaContinuations()
        lane.is_current=lambda *_:True
        self.window.runtime.lifecycle=SimpleNamespace(astrbot_config_mgr=SimpleNamespace(get_conf=lambda _:{'plugin_set':['*']}))
        trace=[]
        ready=asyncio.Event()

        @session_waiter(timeout=4,record_history_chains=True)
        async def waiter(control,source):
            self.assertTrue(COMMAND_MODEL_READONLY.get())
            text=source.get_messages()[0].text
            self.assertEqual(control.get_history_chains()[-1][0].text,text)
            trace.append((str(source.message_obj.message_id),text))
            if len(trace)==1: ready.set()
            else: control.stop()

        async def call(slot, event, *args, **_):
            if slot[0].event_type is WAIT:
                self.assertEqual(event.message_obj.message_id,'20001')
                asyncio.get_running_loop().call_soon(self.opened.set)
                await waiter(event)
            elif slot[0].event_type is EventType.AdapterMessageEvent:
                self.assertEqual(event.message_obj.message_id,'20001','the SDK waiter owns this follow-up, not the entry hook')
            elif slot[0].event_type is REQUEST:
                args[0].system_prompt='applied after the actual SDK waiter returned'
            return True

        self.window.call=call
        def with_proof(mid):
            row=member(mid)
            return {**row,'readScope':f'{int(mid)+10:032x}','waiterScope':f'{int(mid)+100:032x}'}

        with patch('native_media_continuation.event_context',lambda _:nullcontext()), \
             patch('native_media_continuation.plugin_id_for_callback',return_value='fixture/unlisted'):
            task=asyncio.create_task(self.window.prepare(request({'nonce':self.nonce,'members':[with_proof('20001')],
                'sdkSessionWaiter':True,'liveFollowups':True})))
            self.addAsyncCleanup(self.finish_task,task)
            await asyncio.wait_for(self.opened.wait(),1)
            self.assertEqual((await self.follow(with_proof('20002'))).status,200)
            await asyncio.wait_for(ready.wait(),0.35)
            self.assertFalse(task.done())
            self.assertEqual((await self.follow(with_proof('20003'),position=2)).status,200)
            result=json.loads((await asyncio.wait_for(task,1)).text)
            self.assertEqual(trace,[('20002','text 20002'),('20003','text 20003')])
            self.assertEqual(result['memberIds'],['20001','20002','20003'])
            self.assertEqual(result['patch']['system'],'applied after the actual SDK waiter returned')
            self.assertEqual(self.window.sdk_waiter_deliveries,2)
            self.assertEqual(lane.media_continuations.completed,0)
            self.assertFalse(USER_SESSIONS)
            evidence=with_proof('20003')
            self.probe.assert_any_await(self.socket,self.lease,evidence['waiterScope'],waiter_delivery=[
                evidence['readScope'],'group','12700','12701','12702','20003'])
            self.window.drop_ticket(result['ticket'])

    async def test_revoked_delivery_proof_cannot_reenter_an_old_sdk_wait(self):
        delivered=[]
        lane=self.window.runtime.plain_request
        lane.media_continuations=MediaContinuations()
        lane.is_current=lambda *_:True
        self.window.runtime.lifecycle=SimpleNamespace(astrbot_config_mgr=SimpleNamespace(get_conf=lambda _:{}))
        self.probe.side_effect=lambda *args,**kw:'waiter_delivery' not in kw

        @session_waiter(timeout=3)
        async def waiter(control,source):
            delivered.append(source)
            control.stop()

        async def call(slot,event,*_args,**_kw):
            self.assertEqual(event.message_obj.message_id,'20001')
            if slot[0].event_type is WAIT:
                asyncio.get_running_loop().call_soon(self.opened.set)
                await waiter(event)
            return True

        self.window.call=call
        with patch('native_media_continuation.plugin_id_for_callback',return_value='fixture/unlisted'):
            task=asyncio.create_task(self.window.prepare(request({'nonce':self.nonce,'members':[member('20001')],
                'sdkSessionWaiter':True,'liveFollowups':True})))
            self.addAsyncCleanup(self.finish_task,task)
            await asyncio.wait_for(self.opened.wait(),1)
            self.assertEqual((await self.follow({**member('20002'),'readScope':'a'*32,'waiterScope':'b'*32})).status,200)
            reply=json.loads((await asyncio.wait_for(task,1)).text)
        self.assertEqual(reply['state'],'unavailable')
        self.assertEqual(self.window.sdk_waiter_blocked,1)
        self.assertEqual(delivered,[])
        self.assertFalse(self.window.results)
        self.assertFalse(USER_SESSIONS)

    async def test_approved_attachment_runs_only_the_open_sdk_waiter(self):
        from aiocqhttp.exceptions import ApiNotAvailable
        from native_ingress import NativeIngress
        lane=self.window.runtime.plain_request
        lane.media_continuations=MediaContinuations()
        lane.is_current=lambda *_:True
        self.window.runtime.lifecycle=SimpleNamespace(astrbot_config_mgr=SimpleNamespace(get_conf=lambda _:{}))
        onebot=self.window.runtime.onebot
        project_text=onebot.plain_event
        scopes=onebot.event_read_scopes={}
        native_ingress=NativeIngress(self.window.runtime)
        self.addCleanup(native_ingress.media_files.close)
        onebot.current=onebot.platform_is_ready
        self.window.runtime.ingress.copy_wait_attachment=native_ingress.copy_wait_attachment
        source='a'*32
        prepared=Event(member('20002')['packet'])
        prepared.message_obj.message=[Image(file='',url='https://gchat.qpic.cn/fixture')]
        prepared.set_extra('napatri_inbound_components',('image',))
        prepared.set_extra('napatri_media_status',{0:'ready'})
        from plain_request_hooks import event_identity
        parts = prepared.message_obj.message[:]
        native_ingress.remember(source,self.socket,self.lease,event_identity(prepared),prepared,False,
                               attachment=(parts,{0:'ready'},0))
        prepared.message_obj.message=[Image(file='other-plugin-path')]

        async def project(envelope,kind,*,observing=False):
            event=await project_text(envelope,kind)
            if observing:
                event.message_obj.message=[Image(file='')]
                event.set_extra('napatri_inbound_components',('image',))
                scopes[event]=(self.lease,envelope['readScope'])
            return event
        onebot.plain_event=project
        seen=[]

        @session_waiter(timeout=3,record_history_chains=True)
        async def waiter(control,arrival):
            self.assertTrue(COMMAND_MODEL_READONLY.get())
            self.assertIsInstance(arrival.get_messages()[0],Image)
            self.assertEqual(arrival.get_messages()[0].url,'https://gchat.qpic.cn/fixture')
            self.assertEqual(arrival.get_extra('napatri_media_status'),{0:'ready'})
            with self.assertRaises(ApiNotAvailable): await arrival.send(None)
            seen.append(arrival.message_obj.message_id)
            arrival.get_messages().clear()
            control.stop()

        async def call(slot,event,*_args,**_kw):
            self.assertEqual(event.message_obj.message_id,'20001')
            self.assertIn(slot[0].event_type,(WAIT,EventType.AdapterMessageEvent))
            if slot[0].event_type is WAIT:
                asyncio.get_running_loop().call_soon(self.opened.set)
                await waiter(event)
            return True
        self.window.call=call
        payload={'nonce':self.nonce,'members':[member('20001')],'sdkSessionWaiter':True,'liveFollowups':True,'attachmentFollow':True}
        follow={**member('20002'),'structured':True,'readScope':source,'waiterScope':'d'*32}
        with (patch('native_media_continuation.event_context',lambda _:nullcontext()),
              patch('native_media_continuation.plugin_id_for_callback',return_value='fixture/unlisted')):
            task=asyncio.create_task(self.window.prepare(request(payload)))
            self.addAsyncCleanup(self.finish_task,task)
            await asyncio.wait_for(self.opened.wait(),1)
            post={'nonce':self.nonce,'anchor':'20001','native':follow}
            self.assertEqual((await self.window.attachment(request({**post,'anchor':'20006'}))).status,409)
            outside={**follow,'packet':{**follow['packet'],'user_id':'12709'}}
            self.assertEqual((await self.window.attachment(request({**post,'native':outside}))).status,409)
            self.assertEqual((await self.window.attachment(request(post))).status,200)
            result=json.loads((await asyncio.wait_for(task,1)).text)
            self.assertEqual(result['state'],'unchanged')
            self.assertNotIn('ticket',result)
            self.assertEqual((await self.window.attachment(request(post))).status,409)
        self.probe.assert_any_await(self.socket,self.lease,'d'*32,waiter_delivery=[source,'group','12700','12701','12702','20002','20001',self.nonce])
        self.assertEqual(seen,['20002'])
        self.assertIn(source,native_ingress.observed)
        self.assertEqual(len(prepared.get_messages()),1)
        self.assertEqual(self.window.attachment_deliveries,1)
        self.assertEqual(self.window.live_appended,0)
        self.assertFalse(USER_SESSIONS)

    async def test_cancel_does_not_leave_a_window_or_replay_the_old_wait(self):
        task=await self.open()
        answer=await self.window.cancel(request({"nonce":self.nonce,"lease":self.lease}))
        self.assertEqual(json.loads(answer.text)["state"],"closed")
        self.assertEqual(json.loads((await asyncio.wait_for(task,1)).text)["state"],"closed")
        self.assertEqual((await self.follow(member("20005"))).status,409)
        self.assertFalse(self.window.cohorts)
        self.assertFalse(self.window.results)


if __name__ == "__main__":
    unittest.main()
