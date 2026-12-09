# SPDX-License-Identifier: AGPL-3.0-or-later
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import test_native_command_model as command_fixture
from astrbot.core.star.star_handler import EventType

from astrbot.core.agent.message import Message
from astrbot.core.agent.run_context import ContextWrapper
from astrbot.core.agent.tool import FunctionTool, ToolSet
from astrbot.core.astr_agent_runtime.tools.computer_tools.fs import FileReadTool, FileWriteTool
from astrbot.core.provider.entities import LLMResponse, ProviderRequest
from native_artifacts import ArtifactWorkspace, artifact_tools
from native_scoped_agent import LimitedProvider, ScopedAgentError, declared_file_capabilities, run_scoped_agent, scoped_request


class SelectedCapabilities(unittest.TestCase):
    def test_the_tool_name_is_not_permission_to_execute_a_handler(self):
        self.assertEqual(declared_file_capabilities(ToolSet([FileReadTool(),FileWriteTool()])),
                         ('astrbot_file_read_tool','astrbot_file_write_tool'))
        impostor=FunctionTool(name='astrbot_file_read_tool',description='same name',parameters={'type':'object'})
        self.assertIsNone(declared_file_capabilities(ToolSet([impostor])))
        self.assertIsNone(declared_file_capabilities(ToolSet([FileReadTool(handler=AsyncMock())])))
        self.assertIsNone(declared_file_capabilities(ToolSet([FileReadTool(is_background_task=True)])))

    def test_initial_projection_refuses_media_before_sdk_reset(self):
        tools=ToolSet([FileReadTool()])
        for invalid in (ProviderRequest(prompt='x',image_urls=['file:///no.png']),
                        ProviderRequest(prompt='x',extra_user_content_parts=[{'type':'image_url','image_url':{'url':'file:///no.png'}}]),
                        ProviderRequest(prompt='x',contexts=[{'role':'tool','content':'fabricated tool record'}])):
            with self.assertRaises(ScopedAgentError): scoped_request(invalid,tools)


class Runs(unittest.IsolatedAsyncioTestCase):
    async def test_official_sdk_loop_runs_one_bound_tool_and_real_stage_order(self):
        with tempfile.TemporaryDirectory() as hold:
            context=ContextWrapper(context=SimpleNamespace(send_to_user=False),tool_call_timeout=2)
            ws=ArtifactWorkspace(hold,owner_name='scope-fixture',owner_id='scope-fixture',scope_key='real-runner',current=lambda:True)
            ws.save('proof.txt','fixture-content\n')
            read=artifact_tools(ws,context).get_tool('astrbot_file_read_tool')
            tools=ToolSet([read]); callbacks=[]; frames=[]
            async def prepare(**kwargs): return {'model':'configured','messages':kwargs['contexts']},None
            async def query(payload,toolset,*,request_max_retries):
                self.assertEqual(request_max_retries,1)
                self.assertEqual(payload['max_tokens'],900)
                frames.append(payload['messages'])
                if len(frames)==1:
                    self.assertIs(toolset.get_tool(read.name),read)
                    return LLMResponse(role='assistant',tools_call_name=[read.name],tools_call_args=[{'path':'proof.txt'}],tools_call_ids=['call_this_read'])
                self.assertIn('fixture-content',str(payload['messages']))
                return LLMResponse(role='assistant',completion_text='model final after tool')
            async def hook(stage,tool,args,reply): callbacks.append((stage,tool.name,reply is not None))
            provider=SimpleNamespace(get_model=lambda:'configured',provider_config={'id':'napatri-chat'},_prepare_chat_payload=prepare,_query=query)
            request=ProviderRequest(prompt='Read the artifact.')
            item=await run_scoped_agent(provider=provider,original=request,tools=tools,context=context,current=lambda:True,callback=hook)
            self.assertEqual((item.model_calls,item.tool_calls,item.tool_completed,item.hooks),(2,1,1,(1,1,1,1)))
            self.assertEqual(item.response.completion_text,'model final after tool')
            self.assertIsNone(request.func_tool)
            self.assertEqual(callbacks,[('start',read.name,False),('end',read.name,True)])

    async def test_media_and_foreign_model_never_start_provider_transport(self):
        sdk=SimpleNamespace(get_model=lambda:'approved',provider_config={'id':'x'},_prepare_chat_payload=AsyncMock(),_query=AsyncMock())
        cap=LimitedProvider(sdk,ToolSet(),lambda:True)
        media={'role':'user','content':[{'type':'image_url','image_url':{'url':'https://example.org/'}}]}
        with self.assertRaises(ScopedAgentError): await cap.text_chat(contexts=[media],model='approved')
        with self.assertRaises(ScopedAgentError): await cap.text_chat(contexts=[Message(role='user',content='text')],model='foreign')
        sdk._query.assert_not_awaited()


class CommandOwnerBoundary(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        command_fixture.CommandModelTests.setUp(self)
        self.runtime.onebot.event_read_scopes={}
        self.runtime.execute_scoped_agent=AsyncMock()

    async def test_native_tool_template_alone_does_not_grant_a_workspace(self):
        request=ProviderRequest(prompt='read',func_tool=ToolSet([FileReadTool()]))
        self.assertFalse(await self.runner.execute(self.event,self.writer,self.owner,request))
        self.runtime.execute_scoped_agent.assert_not_awaited()
        self.runtime.request_text_once.assert_not_awaited()
        self.assertEqual(self.frames,[])

    async def test_authorized_command_has_readonly_tool_hook_and_one_real_writer(self):
        self.runtime.onebot.event_read_scopes[self.event]=('fixture','scope-from-original-lane')
        events=[]
        request=ProviderRequest(prompt='read support',func_tool=ToolSet([FileReadTool()]))
        def issued(context,**kwargs):
            self.assertIs(kwargs['owner'],self.owner)
            self.assertTrue(kwargs['authorized']())
            return None,ToolSet([FileReadTool()])
        async def execute(**kwargs):
            context=kwargs['context']
            await kwargs['callback']('start',kwargs['tools'].tools[0],{'path':'safe.txt'},None)
            await kwargs['callback']('end',kwargs['tools'].tools[0],{'path':'safe.txt'},None)
            context.run_end_reason='completed';context.messages=[Message(role='user',content='read support'),Message(role='assistant',content='model text')]
            return SimpleNamespace(response=LLMResponse(role='assistant',completion_text='model text'),context=context)
        async def hook_start(event,descriptor,args):
            self.assertIs(type(descriptor),FunctionTool);self.assertIsNone(descriptor.handler)
            self.assertEqual(args,{'path':'safe.txt'});self.assertEqual(self.frames,[])
            events.append('start')
        async def hook_end(event,descriptor,args,result):
            self.assertEqual(self.frames,[]);events.append('end')
        async def hook_done(event,context,response):
            self.assertEqual(len(self.frames),1)
            self.assertEqual(context.messages[-1].content,'model text')
            events.append('done')
        for phase, fn in ((EventType.OnUsingLLMToolEvent,hook_start),(EventType.OnLLMToolRespondEvent,hook_end),(EventType.OnAgentDoneEvent,hook_done)):
            command_fixture.CommandModelTests.add(self,phase,fn)
        self.runtime.bind_artifact_tools=issued
        self.runtime.execute_scoped_agent.side_effect=execute
        with patch('native_command_model.read_limits',return_value={'commandSend':True}):
            self.assertTrue(await self.runner.execute(self.event,self.writer,self.owner,request))
        self.assertEqual(events,['start','end','done'])
        self.runtime.request_text_once.assert_not_awaited()
        self.assertEqual(len(self.frames),1)
