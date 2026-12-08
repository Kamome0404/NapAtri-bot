# SPDX-License-Identifier: AGPL-3.0-or-later
"""The exact current media event and its own scoped reply ticket."""
import json
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from native_ingress import NativeIngress
from plain_request_hooks import DECORATE, DONE, NativePlainRequestHooks, event_identity
from test_native_model_response import RawEvent, response_request


class MediaEvent(RawEvent):
    def __init__(self, mid):
        super().__init__(mid)
        self._extras['napatri_inbound_components'] = ('image',)

    def get_extra(self, key, default=None): return self._extras.get(key, default)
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
