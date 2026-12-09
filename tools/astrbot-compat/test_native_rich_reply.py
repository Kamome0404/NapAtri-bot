# SPDX-License-Identifier: AGPL-3.0-or-later
"""The exact current media event and its own scoped reply ticket."""
import asyncio
import json
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.core.message.components import Image
from astrbot.core.star.star_handler import EventType
from native_command_reply import COMMAND_MODEL_READONLY
from native_ingress import NativeIngress
from plain_request_hooks import DECORATE, DONE, REQUEST, NativePlainRequestHooks, event_identity
from test_native_model_response import RawEvent, response_request


class MediaEvent(RawEvent):
    def __init__(self, mid):
        super().__init__(mid)
        self._extras['napatri_inbound_components'] = ('image',)
        self.message_obj.message = [Image(file='')]

    def get_extra(self, key, default=None): return self._extras.get(key, default)
    def get_result(self): return getattr(self,'result',None)
    def get_message_str(self): return ''
    def is_private_chat(self): return True


class RichReplies(unittest.IsolatedAsyncioTestCase):
    async def test_media_scope_and_exact_caption_required_and_transient_has_no_terminal_ticket(self):
        onebot = SimpleNamespace(socket=object(),platform_is_ready=lambda *_:True,plain_event=AsyncMock(return_value=MediaEvent('20130')))
        retention = AsyncMock(return_value=False)
        ingress = SimpleNamespace(retention_current=retention,take_observed=lambda *args:(args[-1],False))
        runtime = SimpleNamespace(onebot=onebot,ingress=ingress,text_window=SimpleNamespace(matching_result=lambda *_:None),
            descriptor={'model':'fixture-model'})
        lane = NativePlainRequestHooks(runtime)
        lane.message_scope = lambda _event:nullcontext({})
        lane.persona_manager = lambda:None
        star = SimpleNamespace(name='unlisted-structured-hook',star_cls=object())
        lane.handlers = lambda _config, phase: [(object(),star)] if phase in (DECORATE,DONE) else []
        native = {'structured':True,'lease':'9'*32,'readScope':'8'*32,'mediaScope':'7'*32,
            'packet':{'message_type':'private','self_id':'19746','user_id':'19745','message_id':'20130'}}
        payload = {'native':native,'nonce':'1'*32,'kind':'private','prompt':'','transient':True}
        with patch('plain_request_hooks.event_context',lambda _event:nullcontext()):
            denied = json.loads((await lane.prepare(response_request(payload))).text)
            self.assertEqual(denied['state'],'not_available')
            onebot.plain_event.assert_not_called()
            retention.assert_awaited_once_with(onebot.socket,native['lease'],native['mediaScope'],response_media=[native['readScope'],'private','19746','19745','','20130'])
            retention.return_value = True
            mismatch = json.loads((await lane.prepare(response_request({**payload,'prompt':'not the current caption'}))).text)
            self.assertEqual(mismatch['state'],'not_available')
            admitted = json.loads((await lane.prepare(response_request(payload))).text)
            self.assertTrue(admitted['decorate'])
            self.assertFalse(admitted['delivery'])
            self.assertEqual(lane.structured_requests,1)
            self.assertEqual(lane.pending[admitted['deliveryTicket']].request.prompt,'')
            lane.discard(admitted['deliveryTicket'])

    def media_lane(self, wait, request=None):
        event=MediaEvent('20130')
        onebot=SimpleNamespace(socket=object(),platform_is_ready=lambda *_:True,plain_event=AsyncMock(return_value=event))
        retention=AsyncMock(return_value=True)
        ingress=SimpleNamespace(retention_current=retention,take_observed=lambda *args:(args[-1],False))
        runtime=SimpleNamespace(onebot=onebot,ingress=ingress,text_window=SimpleNamespace(matching_result=lambda *_:None),
                                descriptor={'model':'fixture-model'})
        lane=NativePlainRequestHooks(runtime)
        lane.message_scope=lambda _:nullcontext({})
        lane.persona_manager=lambda:None
        lane.is_current=lambda *_:True
        entry=SimpleNamespace(name='fixture_native_media',plugin_id='fixture/native',star_cls=object())
        phase=EventType.OnWaitingLLMRequestEvent
        slots={phase:[(SimpleNamespace(event_type=phase,event_filters=[],handler=wait),entry)]}
        if request:
            slots[REQUEST]=[(SimpleNamespace(event_type=REQUEST,event_filters=[],handler=request),entry)]
        lane.handlers=lambda _config,key:slots.get(key,[])
        body={'native':{'structured':True,'lease':'9'*32,'readScope':'8'*32,'mediaScope':'7'*32,
                        'packet':{'message_type':'private','self_id':'19746','user_id':'19745','message_id':'20130'}},
              'nonce':'1'*32,'kind':'private','prompt':'','transient':True}
        return lane,event,body

    async def test_media_wait_runs_before_model_hook_without_using_a_new_send_or_media_source(self):
        seen=[]
        async def waiting(event):
            self.assertTrue(COMMAND_MODEL_READONLY.get())
            self.assertIsInstance(event.message_obj.message[0],Image)
            with self.assertRaises(ApiNotAvailable): await event.send(None)
            event.message_obj.message.clear()  # Cannot erase the source for the next phase.
            event.get_extra('provider_request').prompt='rewritten through a wait hook'
            seen.append('wait')
        async def request(event,value):
            self.assertIsInstance(event.message_obj.message[0],Image)
            self.assertEqual(value.prompt,'')
            seen.append('request')
        lane,event,body=self.media_lane(waiting,request)
        with patch('plain_request_hooks.event_context',lambda _:nullcontext()):
            ready=json.loads((await lane.prepare(response_request(body))).text)
        self.assertEqual(ready['state'],'unchanged')
        self.assertEqual(seen,['wait','request'])
        self.assertIsInstance(event.message_obj.message[0],Image)

    async def test_no_media_wait_before_original_grant_and_no_late_veto_on_timeout(self):
        started=[]
        async def waiting(event):
            started.append(True)
            event.stopped=True
            await asyncio.sleep(4)
        lane,event,body=self.media_lane(waiting)
        with patch('plain_request_hooks.event_context',lambda _:nullcontext()):
            lane.runtime.ingress.retention_current.return_value=False
            rejected=json.loads((await lane.prepare(response_request(body))).text)
            self.assertEqual(rejected['state'],'not_available');self.assertEqual(started,[])
            lane.runtime.ingress.retention_current.return_value=True
            ready=json.loads((await lane.prepare(response_request(body))).text)
        self.assertEqual(started,[True]);self.assertFalse(event.is_stopped())
        self.assertEqual(ready['state'],'unchanged')

    async def test_completed_wait_veto_only_counts_while_original_media_connection_is_current(self):
        for revoked in (False,True):
            valid=True
            async def waiting(event):
                nonlocal valid
                event.stopped=True
                if revoked:
                    valid=False
            lane,_event,body=self.media_lane(waiting)
            lane.runtime.onebot.platform_is_ready=lambda *_:valid
            with patch('plain_request_hooks.event_context',lambda _:nullcontext()):
                reply=json.loads((await lane.prepare(response_request(body))).text)
            self.assertEqual(reply['state'],'expired' if revoked else 'stopped')
            self.assertEqual(lane.rich_wait_stops,0 if revoked else 1)

    async def test_only_exact_observation_is_reused_and_media_cache_cannot_grow_unbounded(self):
        socket = object()
        onebot = SimpleNamespace(current=lambda source,_lease:source is socket)
        ingress = NativeIngress(SimpleNamespace(onebot=onebot))
        first, different = MediaEvent('20130'), MediaEvent('20131')
        cost = 8*1024*1024
        ingress.remember('one',socket,'lease',event_identity(first),first,False,cost)
        ingress.remember('two',socket,'lease',event_identity(different),different,False,cost)
        self.assertNotIn('two',ingress.observed)
        self.assertEqual(ingress.rich_event_bytes,2*cost)
        self.assertEqual(ingress.take_observed('one',socket,'lease',different),(different,False))
        self.assertEqual(ingress.take_observed('one',socket,'lease',MediaEvent('20130')),(first,False))
        self.assertEqual(ingress.rich_event_bytes,0)
        self.assertNotIn('one',ingress.observed)


if __name__=='__main__':
    unittest.main()
