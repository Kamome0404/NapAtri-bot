# SPDX-License-Identifier: AGPL-3.0-or-later
"""Author-owned SDK result chains, with actual required OneBot receipt shapes."""
from contextlib import nullcontext
import json
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from astrbot.core.message.components import Image, Plain
from astrbot.core.message.message_event_result import MessageEventResult
from astrbot.core.provider.entities import ProviderRequest
from plain_request_hooks import DECORATE, NativePlainRequestHooks, PendingDelivery, event_identity, receive_parts, structured_specs
from test_native_model_response import RawEvent, response_request


class Event(RawEvent):
    def set_result(self,result): self.result=result
    def get_result(self): return getattr(self,'result',None)
    def clear_result(self): self.result=None


class StructuredResultTests(unittest.IsolatedAsyncioTestCase):
    async def test_unlisted_plugin_prepares_one_real_chain_with_only_typed_confirmations(self):
        sdk=NativePlainRequestHooks(SimpleNamespace(onebot=SimpleNamespace(platform_is_ready=lambda *_:True)))
        sdk.message_scope=lambda _event:nullcontext({})
        sdk.is_current=lambda *_:True
        event=Event('21005')
        ticket='4'*32;issued=int(time.time()*1000)
        png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR0IAAAAASUVORK5CYII='

        async def decorate(found):
            self.assertIs(found,event)
            found.set_result(MessageEventResult(chain=[Plain(text='caption'),Image.fromBase64(png)]))

        async def denied_path(found):
            found.set_result(MessageEventResult(chain=[Image.fromURL('https://example.invalid/not-a-local-attachment')]))

        first=(SimpleNamespace(event_type=DECORATE,handler=decorate),
               SimpleNamespace(name='unlisted_result_writer',root_dir_name='fixture',plugin_id='fixture/one'),object())
        second=(SimpleNamespace(event_type=DECORATE,handler=denied_path),
                SimpleNamespace(name='unlisted_unbounded_result',root_dir_name='fixture',plugin_id='fixture/two'),object())
        sdk.active_phase=lambda *_: iter((first,second))
        item=PendingDelivery(event,event_identity(event),ProviderRequest(prompt='current input'),object(),'a'*32,{DECORATE:(first,second)},issued,Mock())
        sdk.pending[ticket]=item
        payload={'ticket':ticket,'lease':item.lease,'anchor':'21005','modelText':'raw output','allowStructured':True}
        with patch('plain_request_hooks.event_context',lambda _:nullcontext()):
            result=json.loads((await sdk.decorate(response_request(payload))).text)
        self.assertEqual(result['state'],'structured')
        self.assertEqual(structured_specs(result['batches']),[(['text','image'],'caption')])
        self.assertEqual(sdk.decorating_unsupported,1)
        self.assertEqual(sdk.structured_results,1)
        self.assertEqual(sdk.pending[ticket].structured_chain[0].text,'caption')
        at=issued+1
        valid={'id':'21006','text':'caption','at':at,'kinds':['text','image']}
        expected=structured_specs(item.structured_batches)
        self.assertEqual(receive_parts([valid],'21005',issued,at,expected),[valid])
        self.assertIsNone(receive_parts([{**valid,'kinds':['text']}],'21005',issued,at,expected))
        self.assertIsNone(receive_parts([{**valid,'id':'21005'}],'21005',issued,at,expected))
        self.assertIsNone(receive_parts([], '21005',issued,at,expected))


if __name__=='__main__':
    unittest.main()
