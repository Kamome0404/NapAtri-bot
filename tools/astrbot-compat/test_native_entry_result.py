# SPDX-License-Identifier: AGPL-3.0-or-later
"""Native message result is separate from a model or standalone send."""
from contextlib import nullcontext
import json
import time
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageEventResult
from astrbot.core.provider.entities import ProviderRequest
from plain_request_hooks import DONE, ENTRY, REQUEST, SENT, NativePlainRequestHooks, event_identity
from test_native_model_response import RawEvent, response_request


class Event(RawEvent):
    def get_extra(self, key, default=None): return self._extras.get(key,default)
    def is_private_chat(self): return True
    def get_result(self): return getattr(self,'result',None)
    def set_result(self,result): self.result=result
    def clear_result(self): self.result=None


class EntryResultTests(unittest.IsolatedAsyncioTestCase):
    async def test_unused_model_projection_notifies_only_real_sdk_sent_phase(self):
        event=Event('20301')
        socket,lease=object(),'2'*32
        onebot=SimpleNamespace(socket=socket,platform_is_ready=lambda s,l:s is socket and l==lease)
        lane=NativePlainRequestHooks(SimpleNamespace(onebot=onebot))
        lane.message_scope=lambda _event:nullcontext({})
        lane.is_current=lambda *_:True
        happened=[]
        async def done(*_): self.fail('Do not manufacture a model-complete event for an unused request')
        async def sent(e):
            self.assertIsNone(e.get_extra('provider_request'))
            happened.append((e.get_result().chain[0].text,e.get_extra('napatri_confirmed_receipts')[0]['id']))
        owner=SimpleNamespace(name='unlisted_registered_sender',plugin_id='fixture/sent',star_cls=object())
        slots={phase:[(SimpleNamespace(event_type=phase,handler=fn),owner)] for phase,fn in ((DONE,done),(SENT,sent))}
        lane.handlers=lambda config=None,phase=REQUEST:slots.get(phase,[])
        req=ProviderRequest(prompt='original',session_id=event.unified_msg_origin,model='configured',system_prompt='unused')
        event.set_extra('provider_request',req)
        phases={phase:lane.take_snapshot(rows) for phase,rows in slots.items()}
        fields=lane.delivery_ticket(event,event_identity(event),req,socket,lease,phases)
        ticket=fields['deliveryTicket'];self.addCleanup(lane.discard,ticket)
        receipts=[{'id':'20931','text':'actual sent text','at':int(time.time()*1000)}]
        data={'ticket':ticket,'lease':lease,'anchor':'20301','sendOnly':True,'modelText':None,'receipts':receipts}
        with patch('plain_request_hooks.event_context',lambda _:nullcontext()):
            self.assertEqual((await lane.delivered(response_request({**data,'lease':'other'}))).status,409)
            self.assertEqual((await lane.delivered(response_request({**data,'receipts':[]}))).status,400)
            self.assertEqual((await lane.delivered(response_request({**data,'modelText':'unused draft'}))).status,400)
            self.assertEqual((await lane.delivered(response_request({**data,'sendOnly':'true'}))).status,400)
            self.assertEqual(happened,[])
            self.assertEqual((await lane.delivered(response_request(data))).status,200)
            self.assertEqual((await lane.delivered(response_request(data))).status,409)
        self.assertEqual(happened,[('actual sent text','20931')])
        self.assertEqual((lane.deliveries,lane.send_only_deliveries,lane.direct_deliveries),(1,1,0))
        self.assertEqual(dict(lane.done_by),{})
        self.assertTrue(fields['sendOnly'])

    async def test_original_sdk_result_even_without_model_needs_real_typed_receipts(self):
        event=Event('20452')
        onebot=SimpleNamespace(socket=object(),platform_is_ready=lambda *_:True,plain_event=AsyncMock(return_value=event))
        ingress=SimpleNamespace(claim_adapter=lambda *_:True,take_observed=lambda *args:(args[-1],False))
        runtime=SimpleNamespace(onebot=onebot,ingress=ingress,text_window=SimpleNamespace(matching_result=lambda *_:None),descriptor={'model':'configured'})
        lane=NativePlainRequestHooks(runtime)
        lane.message_scope=lambda _event:nullcontext({})
        lane.persona_manager=lambda:None
        lane.is_current=lambda *_:True
        happened=[]
        async def receive(_event): yield MessageEventResult(chain=[Plain(text='original SDK reply')])
        async def should_not_run(*_): self.fail('No model callback on a direct result')
        async def after(_event):
            happened.append((_event.get_result().chain[0].text,_event.get_extra('napatri_confirmed_receipts')[0]['id']))
        owner=SimpleNamespace(name='unlisted_sdk_result',root_dir_name='fixture-result',plugin_id='fixture/entry',star_cls=object())
        slots={phase:[(SimpleNamespace(event_type=phase,event_filters=[],handler=fn),owner)] for phase,fn in (
            (ENTRY,receive),(REQUEST,should_not_run),(DONE,should_not_run),(SENT,after))}
        lane.handlers=lambda config=None,phase=REQUEST:slots.get(phase,[])
        lease='1'*32
        with patch('plain_request_hooks.event_context',lambda _:nullcontext()):
            response=await lane.prepare(response_request({'nonce':'3'*32,'kind':'private','prompt':'real input','allowEntryResult':True,
                'native':{'lease':lease,'packet':{'message':[{'type':'text','data':{'text':'real input'}}]}}}))
            pending=json.loads(response.text)
            self.assertEqual(pending['state'],'entry_result')
            ticket=pending['deliveryTicket']
            self.addCleanup(lane.discard,ticket)
            self.assertFalse(pending['observe']);self.assertFalse(pending['decorate']);self.assertTrue(pending['delivery'])
            self.assertEqual(pending['batches'],[[{'type':'text','data':{'text':'original SDK reply'}}]])
            receipts=[{'id':'20891','text':'original SDK reply','at':int(time.time()*1000),'kinds':['text']}]
            body={'ticket':ticket,'lease':lease,'anchor':'20452','modelText':None,'receipts':receipts}
            self.assertEqual((await lane.delivered(response_request({**body,'modelText':'invented completion'}))).status,400)
            self.assertEqual((await lane.delivered(response_request({**body,'receipts':[]}))).status,400)
            self.assertEqual(happened,[])
            self.assertEqual((await lane.delivered(response_request(body))).status,200)
            self.assertEqual((await lane.delivered(response_request(body))).status,409)
        self.assertEqual(happened,[('original SDK reply','20891')])
        self.assertEqual(lane.direct_results,lane.direct_deliveries)
        self.assertEqual(lane.structured_result_bytes,0)


if __name__=='__main__':
    unittest.main()
