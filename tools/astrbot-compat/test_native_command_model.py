# SPDX-License-Identifier: AGPL-3.0-or-later
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageEventResult
from astrbot.core.provider.entities import ProviderRequest
from native_command_model import NativeCommandModel
from native_command_reply import COMMAND_MODEL_READONLY, CommandReplySink
from native_runtime import ModelCall, NativeRuntime
from plain_request_hooks import DECORATE, DONE, REQUEST, RESPONSE, NativePlainRequestHooks
from test_native_model_response import RawEvent


class Event(RawEvent):
    session_id='19745'
    def get_extra(self,key,default=None): return self._extras.get(key,default)
    def set_result(self,result): self.result=result
    def get_result(self): return getattr(self,'result',None)
    def clear_result(self): self.stopped=False;self.result=None


class CommandModelTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.event=Event('21301')
        self.event.message_obj.raw_message={'message_type':'private','user_id':'19745'}
        self.frames=[]
        async def send(n,action,payload):
            self.frames.append((n,action,payload))
            return {'message_id':'69301'}
        self.writer=CommandReplySink(self.event,send,None)
        self.event.send=self.writer.send
        socket=object()
        onebot=SimpleNamespace(socket=socket,lease='fixture',command_replies={self.event:self.writer},platform_is_ready=lambda *_:True)
        self.registry={}
        self.owner=SimpleNamespace(name='unlisted_command_model',plugin_id='fixture/unlisted',star_cls=object(),
            active=True,activated=True,reserved=False,support_platforms=['aiocqhttp'])
        self.runtime=SimpleNamespace(descriptor={'model':'configured'},connected=True,onebot=onebot,
            request_text_once=AsyncMock(return_value='actual model raw'),lifecycle=SimpleNamespace(star_context=object(),
              astrbot_config_mgr=SimpleNamespace(get_conf=lambda _: {'plugin_set':['*']})))
        lane=self.runtime.plain_request=NativePlainRequestHooks(self.runtime)
        lane.handlers=lambda config=None,phase=REQUEST,instances=None:self.registry.get(phase,[])
        lane.is_current=lambda *_:True
        lane.persona_manager=lambda:None
        self.runner=NativeCommandModel(self.runtime)
        patcher=patch('native_command_model.AstrAgentContext',lambda *a,**k:SimpleNamespace(a=a,k=k))
        patcher.start();self.addCleanup(patcher.stop)

    def add(self,phase,callback):
        self.registry.setdefault(phase,[]).append((SimpleNamespace(event_type=phase,handler=callback),self.owner))

    async def test_one_native_model_request_then_original_receipt_and_no_extra_hook_send(self):
        seen=[]
        async def on_request(event,request):
            self.assertTrue(COMMAND_MODEL_READONLY.get())
            with self.assertRaises(ApiNotAvailable):
                await event.send(MessageEventResult(chain=[Plain(text='extra attempt')]))
            request.prompt='edited original SDK command input'
        async def on_response(_event,response):
            seen.append(('response',response.completion_text))
            response.completion_text='modified draft'
        async def decorate(event):
            seen.append(('decorate',event.get_result().chain[0].text))
            event.set_result(MessageEventResult(chain=[Plain(text='actual result draft')]))
        async def done(event,context,raw):
            seen.append(('done',raw.completion_text,event.get_extra('napatri_confirmed_receipts')[0]['id']))
            self.assertEqual(context.run_end_reason,'completed')
        for phase, fn in ((REQUEST,on_request),(RESPONSE,on_response),(DECORATE,decorate),(DONE,done)):
            self.add(phase,fn)
        result=await self.runner.execute(self.event,self.writer,self.owner,ProviderRequest(prompt='native command input'))
        self.assertTrue(result)
        self.runtime.request_text_once.assert_awaited_once()
        self.assertEqual(self.runtime.request_text_once.call_args.args[0][-1]['content'],'edited original SDK command input')
        self.assertEqual(seen,[('response','actual model raw'),('decorate','modified draft'),('done','actual model raw','69301')])
        self.assertEqual(len(self.frames),1)
        self.assertEqual(self.frames[0][2]['message'],[{'type':'text','data':{'text':'actual result draft'}}])
        self.assertFalse(await self.runner.execute(self.event,self.writer,self.owner,ProviderRequest(prompt='second model')))
        self.runtime.request_text_once.assert_awaited_once()

    async def test_invalid_request_and_unknown_completion_cannot_get_an_extra_reply(self):
        self.assertFalse(await self.runner.execute(self.event,self.writer,self.owner,ProviderRequest(prompt='wrong',model='other')))
        self.runtime.request_text_once.assert_not_called()
        self.runtime.request_text_once.return_value=None
        self.assertFalse(await self.runner.execute(self.event,self.writer,self.owner,ProviderRequest(prompt='real input')))
        self.assertEqual(self.frames,[])
        self.assertEqual(self.runner.confirmed,0)


class SingleRpcTests(unittest.IsolatedAsyncioTestCase):
    async def test_standard_command_json_uses_only_one_model_rpc_and_rejects_tools(self):
        for reply_with_tool in (False,True):
            runtime=SimpleNamespace(connected=True,descriptor={'model':'existing'},cancel_model=AsyncMock())
            call=ModelCall('fixture',object())
            head={'status':200,'headers':{'content-type':'application/json; charset=utf-8'}}
            call.head.set_result(head)
            message={'role':'assistant','content':'literal text'}
            if reply_with_tool: message['tool_calls']=[{'id':'not allowed'}]
            call.put_data(json.dumps({'choices':[{'finish_reason':'stop','message':message}]}).encode())
            call.finish();runtime.open_model=AsyncMock(return_value=(call,head))
            result=await NativeRuntime.request_text_once(runtime,[{'role':'user','content':'admitted command data'}])
            self.assertEqual(result,None if reply_with_tool else 'literal text')
            runtime.open_model.assert_awaited_once()
            body=runtime.open_model.call_args.args[0]
            self.assertEqual(body['model'],'existing')
            self.assertEqual(body['stream'],False)
            self.assertNotIn('tools',body)


if __name__=='__main__':
    unittest.main()
