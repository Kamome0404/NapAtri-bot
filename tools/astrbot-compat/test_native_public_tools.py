# SPDX-License-Identifier: AGPL-3.0-or-later
import json
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import test_native_command_model as command_fixture
from astrbot.core.agent.run_context import ContextWrapper
from astrbot.core.agent.tool import FunctionTool, ToolSet
from astrbot.core.astr_agent_runtime.tools.web_search_tools import DeepSeekFetchWebPageTool, FirecrawlExtractWebPageTool, TavilyExtractWebPageTool
from astrbot.core.provider.entities import ProviderRequest
from native_public_resources import PublicPage, PublicResourceError, PublicResources
from native_public_tools import issued_public_page_tools, source_links
from native_onebot import NativeOneBotBinding
from native_scoped_agent import declared_resource_capabilities

URL = 'https://www.iana.org/help/example-domains'
NAME = 'deepseek_fetch_web_page'


class Selection(unittest.TestCase):
    def test_exact_sdk_type_not_register_name_and_visible_original_link(self):
        for cls, name in ((DeepSeekFetchWebPageTool,NAME),(TavilyExtractWebPageTool,'tavily_extract_web_page'),
                          (FirecrawlExtractWebPageTool,'firecrawl_extract_web_page')):
            self.assertEqual(declared_resource_capabilities(ToolSet([cls()])),(name,))
        imp=FunctionTool(name=NAME,description='wrapper',parameters={'type':'object'})
        self.assertIsNone(declared_resource_capabilities(ToolSet([imp])))
        self.assertIsNone(declared_resource_capabilities(ToolSet([DeepSeekFetchWebPageTool(),FirecrawlExtractWebPageTool()])))
        self.assertEqual(source_links('/read <https://WWW.IANA.ORG/help/example-domains#heading> http://127.0.0.1/ '+URL),(URL,))
        self.assertEqual(source_links('/read nested='+URL),())


class PublicTool(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.context=ContextWrapper(context=None)
        self.current=True
        self.public=SimpleNamespace(read_page=AsyncMock(return_value=PublicPage(URL,'Example Domains','Actual public text.',False)))

    def issue(self, config=None, name=NAME, link=URL):
        return issued_public_page_tools(self.public,self.context,[name],[link],config or {},lambda:self.current).get_tool(name)

    async def test_configured_service_not_replaced_and_take_only_bound_original(self):
        with self.assertRaises(PublicResourceError):
            self.issue({'provider_settings':{'websearch_deepseek_key':['independent service configured']}})
        tool=self.issue()
        for result in (await tool.call(ContextWrapper(context=None),url=URL),
                       await tool.call(self.context,url='https://www.iana.org/domains'),
                       await tool.call(self.context,url=URL,headers={'authorization':'unknown'})):
            self.assertEqual(json.loads(result)['state'],'denied')
        self.public.read_page.assert_not_awaited()
        result=json.loads(await tool.call(self.context,url=URL))
        self.public.read_page.assert_awaited_once_with(URL,same_host=True)
        self.assertEqual((result['state'],result['backend'],result['text'],result['untrusted']),
                         ('read','napatri_static_public_read','Actual public text.',True))

    async def test_unsupported_modes_query_display_and_post_read_revocation(self):
        fire=self.issue(name='firecrawl_extract_web_page')
        self.assertEqual(json.loads(await fire.call(self.context,url=URL,format='html'))['state'],'denied')
        self.public.read_page.assert_not_awaited()
        with_query=URL+'?source=value'
        page=self.issue(link=with_query)
        self.assertNotIn('source=value',await page.call(self.context,url=with_query))
        async def revoked(*a,**kw):
            self.current=False
            return PublicPage(URL,'Expired','Do not expose.',False)
        self.public.read_page.side_effect=revoked
        result=await page.call(self.context,url=with_query)
        self.assertEqual(json.loads(result)['state'],'denied')
        self.assertNotIn('Do not expose.',result)

    async def test_scoped_reader_never_follows_a_new_host(self):
        requests=[]
        class Redirect:
            status=302
            headers={'Location':'https://www.rfc-editor.org/'}
            async def __aenter__(self): return self
            async def __aexit__(self,*_): return None
        class Session:
            def __init__(self,**_): pass
            async def __aenter__(self): return self
            async def __aexit__(self,*_): return None
            def get(self,address,**_): requests.append(address);return Redirect()
        with patch('native_public_resources.aiohttp.ClientSession',Session),patch('native_public_resources.aiohttp.TCPConnector'):
            with self.assertRaises(PublicResourceError): await PublicResources().read_page(URL,same_host=True)
        self.assertEqual(requests,[URL])


class OriginalSourceSnapshot(unittest.IsolatedAsyncioTestCase):
    async def test_original_validated_link_survives_a_command_filter_rewriting_the_event_text(self):
        with tempfile.TemporaryDirectory() as scratch:
            socket=object()
            runtime=SimpleNamespace(socket=socket,connected=True)
            binding=NativeOneBotBinding(runtime)
            binding.socket=socket
            binding.lease='a'*32
            event=command_fixture.Event('80301')
            event.message_obj.raw_message={'message_type':'private','user_id':'19745'}
            event.get_message_str=lambda:'/read '+URL
            envelope={'lease':binding.lease,'replyTicket':'b'*32}
            binding.plain_event=AsyncMock(return_value=event)
            await binding.command_event(envelope,'private','/read '+URL)
            event.get_message_str=lambda:'/read https://example.org/injected'
            owner=SimpleNamespace(name='unlisted',root_dir_name='unlisted',star_cls=object())
            sink=binding.open_command_reply(event,envelope,component_root=scratch,plugin=owner)
            self.assertEqual(sink.public_sources,(URL,))
            binding.close_command_reply(event)


class CommandPublicRead(unittest.IsolatedAsyncioTestCase):
    async def test_model_proposal_cannot_mint_a_link_when_original_command_had_none(self):
        command_fixture.CommandModelTests.setUp(self)
        self.runtime.onebot.event_read_scopes={self.event:('fixture','fixture-scope')}
        self.runtime.execute_scoped_agent=AsyncMock()
        request=ProviderRequest(prompt='web plugin appended '+URL,func_tool=ToolSet([DeepSeekFetchWebPageTool()]))
        with patch('native_command_model.read_limits',return_value={'commandSend':True}):
            self.assertFalse(await self.runner.execute(self.event,self.writer,self.owner,request))
        self.runtime.execute_scoped_agent.assert_not_awaited()
        self.runtime.request_text_once.assert_not_awaited()
        self.assertEqual(self.frames,[])
