# SPDX-License-Identifier: AGPL-3.0-or-later
import json
import time
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from astrbot.core.message.components import Image
from astrbot.core.provider.entities import ProviderRequest
from native_model_response import model_response, response_text
from plain_request_hooks import NativePlainRequestHooks, PendingDelivery, RESPONSE, event_identity


def response_request(body):
    return SimpleNamespace(json=AsyncMock(return_value=body))


class RawEvent:
    role = 'member'
    unified_msg_origin = 'fixture:FriendMessage:19745'

    def __init__(self, mid):
        self.message_obj = SimpleNamespace(message_id=mid)
        self._extras = {}
        self.stopped = False

    def get_self_id(self): return '19746'
    def get_sender_id(self): return '19745'
    def get_platform_name(self): return 'aiocqhttp'
    def get_message_type(self): return 'private'
    def get_group_id(self): return ''
    def clear_result(self): pass
    def set_extra(self, key, value): self._extras[key] = value
    def is_stopped(self): return self.stopped


class Projection(unittest.TestCase):
    def test_original_sdk_text_property_modifies_the_typed_chain(self):
        row = model_response('model original')
        row.completion_text = 'edited twice'
        self.assertEqual(response_text(row, 64), 'edited twice')
        self.assertEqual(response_text(row, 5), None)
        row.result_chain.chain.append(Image.fromURL('https://example.invalid/file'))
        self.assertIsNone(response_text(row, 64))
        row = model_response('draft')
        row.tools_call_ids.append('not authorized')
        self.assertIsNone(response_text(row, 64))


class Dispatch(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.anchor, self.leader = RawEvent('20121'), RawEvent('20120')
        self.window = SimpleNamespace(responses=0,take_for_response=Mock(return_value={}))
        self.runtime = SimpleNamespace(onebot=SimpleNamespace(platform_is_ready=lambda *_: True),text_window=self.window)
        self.lane = NativePlainRequestHooks(self.runtime)
        self.lane.message_scope = lambda _event:nullcontext({})
        self.rows = []
        self.lane.active_phase = lambda _item,_cfg,phase: iter(self.rows) if phase is RESPONSE else iter(())
        self.lane.is_current = lambda *_: True
        patcher=patch('plain_request_hooks.event_context',lambda _event:nullcontext())
        patcher.start();self.addCleanup(patcher.stop)

    def install(self, callbacks, wait=False):
        self.rows=[(SimpleNamespace(event_type=RESPONSE,handler=fn),SimpleNamespace(name=f'community-{idx}', plugin_id=f'community-{idx}'),object())
                   for idx,fn in enumerate(callbacks)]
        self.ticket='3'*32
        self.body={'ticket':self.ticket,'lease':'5'*32,'anchor':'20121','modelText':'model original','useWaitContext':wait}
        self.lane.pending[self.ticket]=PendingDelivery(self.anchor,event_identity(self.anchor),ProviderRequest(prompt='matched cohort'),object(),
            self.body['lease'],{RESPONSE:self.rows},int(time.time()*1000),Mock(),wait_ticket='4'*32 if wait else None)
        return self.rows

    async def test_unlisted_responses_run_in_order_once_and_wait_registration_is_not_repeated(self):
        seen=[]
        async def first(event,response):
            seen.append((event.message_obj.message_id,response.completion_text))
            response.completion_text='edited once'
        async def cannot_smuggle_tool(_event,response):
            response.tools_call_name.append('unexpected')
            response.completion_text='bad edit'
        async def last(event,response):
            seen.append((event.message_obj.message_id,response.completion_text))
            response.completion_text='edited twice'
        rows=self.install([first,cannot_smuggle_tool,last],wait=True)
        self.window.take_for_response.return_value={id(rows[0][0]):(rows[0],self.leader,event_identity(self.leader))}
        reply=await self.lane.respond(response_request(self.body))
        self.assertEqual(json.loads(reply.text),{'ok':True,'state':'changed','text':'edited twice'})
        self.assertEqual(seen,[('20120','model original'),('20121','edited once')])
        self.assertEqual(self.window.responses,1)
        self.assertEqual(self.lane.model_response_callbacks,3)
        self.assertEqual(self.lane.projection_limits['model_response_shape'],1)
        self.assertEqual((await self.lane.respond(response_request(self.body))).status,409)

    async def test_stopped_response_cannot_be_reported_delivered(self):
        async def stop(event,_response): event.stopped=True
        self.install([stop])
        reply=await self.lane.respond(response_request(self.body))
        self.assertEqual(json.loads(reply.text)['state'],'stopped')
        self.assertEqual((await self.lane.decorate(response_request(self.body))).status,409)
        self.assertEqual((await self.lane.delivered(response_request(self.body))).status,409)


if __name__=='__main__':
    unittest.main()
