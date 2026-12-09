# SPDX-License-Identifier: AGPL-3.0-or-later
"""Requests and callbacks through the installed SDK, without platform I/O."""
import asyncio
import json
import time
import unittest
from contextlib import nullcontext
from functools import partial
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from astrbot.api.event import AstrMessageEvent
from astrbot.api.platform import AstrBotMessage, MessageMember, MessageType, PlatformMetadata
from astrbot.core.agent.tool import FunctionTool, ToolSet
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageEventResult
from astrbot.core.provider.func_tool_manager import FunctionToolManager
from astrbot.core.star.context import Context
from astrbot.core.star.star import star_map
from astrbot.core.star.star_handler import EventType
from astrbot.core.utils.plugin_scope import current_plugin_id
from native_command_reply import COMMAND_MODEL_READONLY
from plain_request_hooks import DONE, REQUEST, SENT, NativePlainRequestHooks
from test_native_model_response import response_request

MODULE='data.plugins.fixture_plain_tool.main'
LEASE='1'*32
SCOPE='2'*32
GRANT='3'*32
MID='12350'
PLAIN_PACKET={'message_type':'private','user_id':'12346','self_id':'12345','message_id':MID,
    'message':[{'type':'text','data':{'text':'original admitted input'}}]}


class OrdinaryToolTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.socket=object()
        message=AstrBotMessage()
        message.type=MessageType.FRIEND_MESSAGE
        message.self_id=PLAIN_PACKET['self_id']
        message.sender=MessageMember(PLAIN_PACKET['user_id'],'fixture')
        message.message_id=MID
        message.message=[Plain(text='original admitted input')]
        message.raw_message=PLAIN_PACKET
        self.event=AstrMessageEvent('original admitted input',message,PlatformMetadata('aiocqhttp','fixture','fixture'),PLAIN_PACKET['user_id'])
        self.owner=SimpleNamespace(name='tool_fixture',root_dir_name='plain_fixture',plugin_id='fixture/plain',star_cls=object(),
                                   activated=True,reserved=False,support_platforms=['aiocqhttp'])
        self.events={}
        self.manager=FunctionToolManager()
        self.lease_check=AsyncMock(return_value=True)
        onebot=SimpleNamespace(socket=self.socket,platform_is_ready=lambda s,l:s is self.socket and l==LEASE,
                               plain_event=AsyncMock(return_value=self.event),event_read_scopes={self.event:(LEASE,SCOPE)})
        self.runtime=SimpleNamespace(onebot=onebot,descriptor={'model':'configured'},
            lifecycle=SimpleNamespace(star_context=Context.__new__(Context),provider_manager=SimpleNamespace(llm_tools=self.manager),
                astrbot_config_mgr=SimpleNamespace(get_conf=lambda _:{'plugin_set':['*']})),
            ingress=SimpleNamespace(take_observed=lambda *args:(args[-1],False),retention_current=self.lease_check),
            text_window=SimpleNamespace(matching_result=lambda *_:None))
        self.lane=NativePlainRequestHooks(self.runtime)
        self.lane.handlers=lambda config=None,phase=REQUEST,instances=None:self.events.get(phase,())
        self.lane.is_current=lambda *args:True
        self.lane.persona_manager=lambda:None
        self.lane.message_scope=lambda _:nullcontext({'plugin_set':['*']})
        for target, values in (
            ('astrbot.core.provider.func_tool_manager.legacy_setting',{'new_callable':AsyncMock,'return_value':{}}),
            ('astrbot.core.provider.func_tool_manager.sp.get_async',{'new_callable':AsyncMock,'return_value':{}}),
        ):
            p=patch(target,**values);p.start();self.addCleanup(p.stop)
        p=patch.dict(star_map,{MODULE:self.owner});p.start();self.addCleanup(p.stop)
        self.addCleanup(self.lane.discard_socket,self.socket)

    def add(self, phase, callback):
        handler=SimpleNamespace(event_type=phase,event_filters=[],handler=callback)
        self.events.setdefault(phase,[]).append((handler,self.owner))

    def declare(self, callback):
        self.manager.add_func('fixture_reader',[{'name':'topic','type':'string'}],'fixture declaration',partial(callback,self.owner.star_cls))
        self.tool=self.manager.get_func('fixture_reader')
        self.tool.handler_module_path=MODULE
        return self.tool

    async def prepare(self, *, grant=GRANT):
        reply=await self.lane.prepare(response_request({'nonce':'4'*32,'kind':'private','prompt':'original admitted input','replyTools':grant,
            'native':{'lease':LEASE,'packet':PLAIN_PACKET,'readScope':SCOPE}}))
        return json.loads(reply.text)

    def body(self, prepared, **extra):
        return {'ticket':prepared['toolTicket'],'lease':LEASE,'anchor':MID,
                'call':{'name':'fixture_reader','id':'sdk_call','arguments':'{"topic":"verified"}'},**extra}

    async def test_prepare_then_one_actual_sdk_callback_on_the_same_event(self):
        actual=[]
        async def callback(instance, event, topic):
            actual.append((instance,event,topic,current_plugin_id.get(),COMMAND_MODEL_READONLY.get()))
            return 'standard callback content'
        raw=self.declare(callback)
        async def choose(event,request):
            self.assertIs(event,self.event)
            request.func_tool=ToolSet([self.manager.get_full_tool_set().get_tool(raw.name)])
            request.system_prompt='configured SDK addition'
        async def start(e,tool,args): actual.append((e,tool.name,args))
        async def end(e,tool,args,ret): actual.append((e,tool.name,ret.content[0].text))
        self.add(REQUEST,choose)
        self.add(EventType.OnUsingLLMToolEvent,start)
        self.add(EventType.OnLLMToolRespondEvent,end)
        prepared=await self.prepare()
        self.assertEqual(prepared['state'],'additions')
        self.assertEqual(prepared['tools'][0]['function']['name'],raw.name)
        self.assertEqual(actual,[])
        self.lease_check.assert_awaited_once_with(self.socket,LEASE,GRANT,reply_tools=[SCOPE,'private','12345','12346','',MID])
        body=self.body(prepared)
        self.assertEqual((await self.lane.tool_rounds.invoke(response_request({**body,'anchor':'other'}))).status,409)
        reply=await self.lane.tool_rounds.invoke(response_request(body))
        self.assertEqual(reply.status,200)
        self.assertEqual(json.loads(reply.text),{'ok':True,'state':'text','id':'sdk_call','content':'standard callback content'})
        self.assertEqual((await self.lane.tool_rounds.invoke(response_request(body))).status,409)
        self.assertEqual(actual,[(self.event,raw.name,{'topic':'verified'}),(self.owner.star_cls,self.event,'verified',self.owner.plugin_id,True),
            (self.event,raw.name,'standard callback content')])
        self.assertEqual((self.lane.tool_rounds.results,self.lane.deliveries),(1,0))

    async def test_tool_trace_requires_actual_retained_result_and_complete_terminal_receipt(self):
        saw=[]
        async def callback(_instance,event,topic):
            self.assertIs(event,self.event)
            return 'actual registered output '+topic
        raw=self.declare(callback)
        async def choose(_event,request): request.func_tool=ToolSet([raw])
        async def done(event,context,response):
            self.assertIs(event,self.event)
            self.assertEqual(context.run_end_reason,'completed')
            self.assertEqual(context.context.send_to_user,False)
            trace=context.messages[-3:]
            self.assertEqual([row.role for row in trace],['assistant','tool','assistant'])
            self.assertIsNone(trace[0].content)
            self.assertEqual(trace[0].tool_calls[0].model_dump(),{'type':'function','id':'sdk_call',
                'function':{'name':raw.name,'arguments':'{"topic":"verified"}'}})
            self.assertEqual((trace[1].tool_call_id,trace[1].content),('sdk_call','actual registered output verified'))
            self.assertEqual(trace[2].content,response.completion_text)
            saw.append(('done',response.completion_text,event.get_result().chain[0].text))
        async def sent(event): saw.append(('sent',event.get_extra('napatri_confirmed_receipts')[0]['id']))
        for phase,fn in ((REQUEST,choose),(DONE,done),(SENT,sent)): self.add(phase,fn)
        prepared=await self.prepare()
        tool_reply=await self.lane.tool_rounds.invoke(response_request(self.body(prepared)))
        self.assertEqual(tool_reply.status,200)
        result=json.loads(tool_reply.text)
        fields={'ticket':prepared['deliveryTicket'],'anchor':MID,'lease':LEASE,'modelText':'final raw model text',
            'receipts':[{'id':'23501','text':'actual rendered reply','at':int(time.time()*1000)}]}
        self.assertEqual((await self.lane.delivered(response_request(fields))).status,400)
        self.assertEqual((await self.lane.delivered(response_request({**fields,'toolProof':'f'*32}))).status,400)
        trusted={**fields,'toolProof':result['continuationProof']}
        self.assertEqual((await self.lane.delivered(response_request({**trusted,'receipts':[]}))).status,400)
        self.assertEqual(saw,[])
        self.assertEqual((await self.lane.delivered(response_request(trusted))).status,200)
        self.assertEqual(saw,[('done','final raw model text','actual rendered reply'),('sent','23501')])
        self.assertEqual((await self.lane.delivered(response_request(trusted))).status,409)
        self.assertEqual(self.lane.tool_done_deliveries,1)

    async def test_tool_native_reply_is_deferred_and_uses_only_receipt_terminal(self):
        sent=[]
        async def callback(_instance,event,topic):
            await event.send(MessageEventResult(chain=[Plain(text='native reply '+topic)]))
            self.assertEqual(sent,[])
            event.stop_event()
        raw=self.declare(callback)
        async def choose(_event,request): request.func_tool=ToolSet([raw])
        async def seen(event): sent.append(event.get_result().chain[0].text)
        async def never(*_): self.fail('no model completion')
        for phase,hook in ((REQUEST,choose),(SENT,seen),(DONE,never)): self.add(phase,hook)
        prepared=await self.prepare()
        reply=await self.lane.tool_rounds.invoke(response_request(self.body(prepared,allowStructured=True)))
        self.assertEqual(reply.status,200)
        result=json.loads(reply.text)
        self.assertEqual(result['state'],'result')
        self.assertEqual(result['batches'],[[{'type':'text','data':{'text':'native reply verified'}}]])
        self.assertEqual(sent,[])
        fields={'ticket':result['deliveryTicket'],'anchor':MID,'lease':LEASE,'modelText':None,
            'receipts':[{'id':'23451','text':'native reply verified','at':int(time.time()*1000),'kinds':['text']}]}
        self.assertEqual((await self.lane.delivered(response_request(fields))).status,200)
        self.assertEqual(sent,['native reply verified'])
        self.assertEqual((await self.lane.delivered(response_request(fields))).status,409)

    async def test_unregistered_equal_name_and_expired_grant_never_run(self):
        callback=AsyncMock(return_value='may not be invoked')
        raw=self.declare(callback)
        fake=FunctionTool(raw.name,raw.description,raw.parameters,handler=callback,handler_module_path=MODULE)
        async def choose(_event,request): request.func_tool=ToolSet([fake])
        self.add(REQUEST,choose)
        dropped=await self.prepare()
        self.assertNotIn('toolTicket',dropped)
        self.lease_check.assert_not_awaited()
        callback.assert_not_awaited()

    async def test_cancel_revokes_actual_inflight_callback_without_retry(self):
        entered=asyncio.Event()
        cleaned=asyncio.Event()
        async def callback(_instance,_event,_topic=None,**_):
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleaned.set()
        raw=self.declare(callback)
        async def choose(_event,request): request.func_tool=ToolSet([raw])
        self.add(REQUEST,choose)
        prepared=await self.prepare()
        body=self.body(prepared)
        task=asyncio.create_task(self.lane.tool_rounds.invoke(response_request(body)))
        await asyncio.wait_for(entered.wait(),1)
        await self.lane.tool_rounds.cancel(response_request(body))
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(cleaned.is_set())
        self.assertEqual((await self.lane.tool_rounds.invoke(response_request(body))).status,409)
        self.assertEqual(self.lane.tool_rounds.results,0)

    async def test_original_permission_is_not_replaced_by_selected_tool_or_model_output(self):
        callback=AsyncMock(return_value='not permitted')
        raw=self.declare(callback)
        async def choose(_event,request): request.func_tool=ToolSet([raw])
        yield_done=AsyncMock()
        got_sent=AsyncMock()
        self.add(REQUEST,choose)
        self.add(DONE,yield_done)
        self.add(SENT,got_sent)
        prepared=await self.prepare()
        with patch.object(self.manager,'_check_tool_permission',new=AsyncMock(return_value={'permission':'admin'})) as permission:
            reply=await self.lane.tool_rounds.invoke(response_request(self.body(prepared)))
        permission.assert_awaited_once()
        result=json.loads(reply.text)
        self.assertIn('did not authorize',result['content'])
        self.assertNotIn('continuationProof',result)
        self.assertEqual(self.lane.tool_rounds.results,0)
        callback.assert_not_awaited()
        receipt={'ticket':prepared['deliveryTicket'],'lease':LEASE,'anchor':MID,'modelText':None,'sendOnly':True,
                 'receipts':[{'id':'23502','at':int(time.time()*1000),'text':'rendered answer to denial'}]}
        self.assertEqual((await self.lane.delivered(response_request(receipt))).status,200)
        got_sent.assert_awaited_once_with(self.event)
        yield_done.assert_not_called()

    async def test_revocation_and_parameter_validation_happen_before_live_callback(self):
        callback=AsyncMock(return_value='never invoked')
        raw=self.declare(callback)
        async def choose(_event,request): request.func_tool=ToolSet([raw])
        self.add(REQUEST,choose)
        prepared=await self.prepare()
        self.lease_check.return_value=False
        reply=await self.lane.tool_rounds.invoke(response_request(self.body(prepared)))
        self.assertEqual(reply.status,409)
        callback.assert_not_awaited()
        self.assertEqual(self.lane.tool_rounds.calls,0)
        from native_plain_tools import arguments
        for payload in ('{"topic": 1}','{"topic": "one", "topic": "two"}','{"topic":NaN}','[]'):
            self.assertIsNone(arguments(payload,SimpleNamespace(schema=raw.parameters)))
