# SPDX-License-Identifier: AGPL-3.0-or-later
"""The SDK's requested text runs through one admitted parent reply."""
import json
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from astrbot.core.agent.message import Message
from astrbot.core.platform.astr_message_event import AstrMessageEvent
from astrbot.core.provider.entities import ProviderRequest
from plain_request_hooks import BEGIN, DECORATE, ENTRY, REQUEST, NativePlainRequestHooks, additions, text_proposal
from native_terminal_context import terminal_text_rows
from test_native_model_response import RawEvent, response_request


class CurrentEvent(RawEvent):
    session_id='19745'
    def get_extra(self,key,default=None): return self._extras.get(key,default)
    def is_private_chat(self): return True
    def clear_result(self): self.stopped=False


class TextProposalTests(unittest.TestCase):
    def test_official_llm_request_is_text_only_and_cannot_select_another_model_or_session(self):
        event=CurrentEvent('23001')
        native=AstrMessageEvent.request_llm(event,prompt='native text request',contexts=[{'role':'assistant','content':'example response'}])
        accepted=text_proposal(native,event,'configured')
        self.assertEqual(accepted.session_id,event.unified_msg_origin)
        self.assertEqual(accepted.model,'configured')
        result=additions(accepted,'real utterance',allow_edits=True)
        self.assertIn('example response',result['before'][0])
        self.assertIn('native text request',result['after'][0])
        self.assertIsNone(additions(accepted,'real utterance')) # Wait lane is still batch-only.
        self.assertEqual([row['role'] for row in terminal_text_rows(accepted,'actual answer')],['assistant','user','assistant'])
        native.session_id='other session'
        self.assertIsNone(text_proposal(native,event,'configured'))
        native.session_id='';native.model='different model'
        self.assertIsNone(text_proposal(native,event,'configured'))
        native.model=None;native.image_urls=['C:/not a file grant']
        self.assertIsNone(text_proposal(native,event,'configured'))
        native.image_urls=[];native.func_tool=object()
        self.assertIsNone(text_proposal(native,event,'configured'))


class Dispatch(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.current=CurrentEvent('23001')
        sdk=self.lane=NativePlainRequestHooks(SimpleNamespace(onebot=SimpleNamespace(socket=object(),
            platform_is_ready=lambda *_:True,plain_event=AsyncMock(return_value=self.current)),
            ingress=SimpleNamespace(claim_adapter=lambda *_:True,take_observed=lambda *args:(args[-1],False)),
            text_window=SimpleNamespace(matching_result=lambda *_:None),lifecycle=SimpleNamespace(star_context=object()),
            descriptor={'model':'configured'}))
        sdk.message_scope=lambda _:nullcontext({})
        sdk.persona_manager=lambda:None
        sdk.is_current=lambda *_:True
        self.registry={}
        sdk.handlers=lambda config=None,phase=REQUEST:self.registry.get(phase,[])
        for name, fn in [('event_context',lambda _:nullcontext()),('AstrAgentContext',lambda *a,**k:SimpleNamespace(a=a,k=k))]:
            patcher=patch('plain_request_hooks.'+name,fn);patcher.start();self.addCleanup(patcher.stop)

    def hook(self,phase,handler):
        plugin=SimpleNamespace(name='unlisted_sdk_extension',plugin_id='fixture/unlisted',star_cls=object())
        row=(SimpleNamespace(event_type=phase,event_filters=[],handler=handler),plugin)
        self.registry.setdefault(phase,[]).append(row)
        return row

    async def prepare(self):
        ret=await self.lane.prepare(response_request({'native':{'lease':'1'*32},'nonce':'4'*32,'prompt':'real utterance','kind':'private'}))
        data=json.loads(ret.text)
        if 'deliveryTicket' in data:
            self.addCleanup(self.lane.discard,data['deliveryTicket'])
        return data

    async def test_explicit_native_request_and_begin_working_text_are_one_shared_plan(self):
        seen=[]
        async def entry(event):
            event.stopped=True
            yield AstrMessageEvent.request_llm(event,prompt='first SDK proposal')
            yield AstrMessageEvent.request_llm(event,prompt='forbidden second model')
        async def edit(_event,request):
            seen.append(request.prompt)
            request.prompt='modified native proposal'
        async def begin(_event,view):
            self.assertEqual(view.messages[-1].content,'modified native proposal')
            self.assertIsNone(view.tools)
            view.messages.insert(0,Message(role='system',content='begin text'))
        async def decorator(_event): pass
        for phase,fn in ((ENTRY,entry),(REQUEST,edit),(BEGIN,begin),(DECORATE,decorator)):
            self.hook(phase,fn)
        result=await self.prepare()
        self.assertEqual(result['state'],'additions')
        self.assertEqual(seen,['first SDK proposal'])
        self.assertEqual(self.lane.owned_proposals,1)
        self.assertEqual(self.lane.agent_begins,1)
        self.assertEqual(self.lane.request_edits,1)
        self.assertIn('modified native proposal',result['patch']['after'][0])
        self.assertEqual(result['patch']['system'],'begin text')
        pending=self.lane.pending[result['deliveryTicket']]
        self.assertEqual(pending.original_prompt,'real utterance')
        self.assertEqual(pending.request.prompt,'modified native proposal')

    async def test_unsupported_proposal_cannot_send_elsewhere_or_steal_admitted_reply(self):
        async def entry(event):
            event.stopped=True
            yield ProviderRequest(prompt='unserved new session',session_id='different QQ')
        self.hook(ENTRY,entry)
        result=await self.prepare()
        self.assertEqual(result['state'],'unchanged')
        self.assertEqual(self.lane.owned_proposals,0)
        self.assertEqual(self.lane.projection_limits['additional_or_unsupported_provider_request'],1)


if __name__=='__main__':
    unittest.main()
