# SPDX-License-Identifier: AGPL-3.0-or-later
import base64
import socket
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from astrbot.core.message.components import File
from astrbot.core.message.message_event_result import MessageChain
from command_attachment import CommandAttachmentScope
from native_command_reply import CommandReplySink, ReplyMaterial, UnsupportedCommandReply
from native_public_resources import PublicResourceError, PublicResolver, PublicResources, public_address, public_url
from native_runtime import NativeRuntime


def record(value, family=socket.AF_INET):
    location = (value, 443, 0, 0) if family == socket.AF_INET6 else (value, 443)
    return family, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', location


class PublicURLTests(unittest.TestCase):
    def test_host_and_redirect_targets_cannot_be_literal_or_private(self):
        for value in ('file:///public.txt','http://127.0.0.1/','http://0177.0.0.1/','https://host.local/',
                      'https://[::1]/','https://public.example.org:8000','https://user@public.example.org/',
                      'https://public.example.org\\private','https://public.example.org/\nother','https://public.example.org:bad/'):
            with self.subTest(value=value), self.assertRaises(PublicResourceError): public_url(value)
        self.assertEqual(public_url('https://Example.com.:443/a?b=c#body'), 'https://example.com/a?b=c')
        for address in ('127.0.0.1','192.168.10.1','100.64.0.1','169.254.169.254','224.0.0.1','::1','::ffff:192.168.1.1',
                        '192.0.0.8','fec0::1','64:ff9b::c0a8:101','2002:c0a8:101::1','fe80::1%test'):
            self.assertFalse(public_address(address))
        self.assertTrue(public_address('93.184.215.14'))


class PublicReads(unittest.IsolatedAsyncioTestCase):
    async def test_mixed_dns_never_returns_a_socket_address(self):
        import asyncio
        loop = asyncio.get_running_loop()
        lookup = AsyncMock(return_value=[record('93.184.215.14'),record('10.0.0.15')])
        with patch.object(loop,'getaddrinfo',lookup):
            with self.assertRaises(PublicResourceError): await PublicResolver().resolve('example.com',443)
            lookup.return_value = [record('93.184.215.14'),record('93.184.215.14')]
            result = await PublicResolver().resolve('example.com',443)
        self.assertEqual([x['host'] for x in result],['93.184.215.14'])
        self.assertTrue(result[0]['flags'] & socket.AI_NUMERICHOST)
        self.assertEqual(result[0]['hostname'],'example.com')

    async def test_static_content_has_no_script_or_dynamic_children(self):
        resources = PublicResources()
        data = b'<html><head><title> Public title </title><style>ignore</style></head><body><h1>Hello &amp; world</h1><script>bad()</script><p>One paragraph</p><template><p>not here</p></template></body></html>'
        with patch.object(resources,'_fetch',AsyncMock(return_value=('https://example.com/','text/html','utf-8',data))):
            page = await resources.read_page('https://example.com/')
        self.assertEqual((page.title,page.text,page.truncated),('Public title','Hello & world\nOne paragraph',False))
        self.assertFalse(resources.status()['requiresChatPlatform'])

    async def test_redirect_revalidates_destination_before_network_and_enforces_type_budget(self):
        resources = PublicResources()
        called = []
        class Response:
            def __init__(self,status,headers=None,content_type='text/html',data=b'hello'):
                self.status,self.headers,self.content_type=status,headers or {},content_type
                self.content_length,self.charset= len(data),'utf-8'
                self.content=self
                self.data=data
            async def __aenter__(self): return self
            async def __aexit__(self,*_): return None
            async def iter_chunked(self,_): yield self.data
        class Session:
            responses=[]
            def __init__(self,**kw):
                assert not kw['trust_env'] and not kw['auto_decompress']
                assert kw['headers']['Accept-Encoding']=='identity'
            async def __aenter__(self): return self
            async def __aexit__(self,*_): return None
            def get(self,url,**kw):
                assert kw['allow_redirects'] is False
                called.append(url)
                return self.responses.pop(0)
        with patch('native_public_resources.aiohttp.ClientSession',Session),patch('native_public_resources.aiohttp.TCPConnector'):
            for target in ('http://127.0.0.1/other','http://example.com/downgrade'):
                called.clear();Session.responses=[Response(302,{'Location':target})]
                with self.assertRaises(PublicResourceError): await resources.read_page('https://example.com/')
                self.assertEqual(called,['https://example.com/'])
            Session.responses=[Response(200,content_type='text/html')]
            with self.assertRaises(PublicResourceError): await resources.read_text_file('https://example.com/')
            Session.responses=[Response(200,content_type='text/plain',data=b'oversized')]
            with self.assertRaises(PublicResourceError): await resources.read_text_file('https://example.com/',3)
            Session.responses=[Response(200,content_type='text/plain',data=b'ready')]
            self.assertEqual(await resources.read_text_file('https://example.com/'),b'ready')
        self.assertEqual(resources.status()['textFilesRead'],1)

    async def test_diagnostic_does_not_accept_a_caller_url_or_need_a_chat_binding(self):
        read=AsyncMock(return_value=SimpleNamespace(title='Example Domains',text='known page',truncated=False))
        read_file=AsyncMock(return_value=b'Official example RFC 2606')
        runtime=SimpleNamespace(closing=False,public_resources=SimpleNamespace(read_page=read,read_text_file=read_file))
        denied=await NativeRuntime.public_page_check(runtime,SimpleNamespace(query_string='url=anything',can_read_body=False))
        self.assertEqual(denied.status,400);read.assert_not_awaited();read_file.assert_not_awaited()
        allowed=await NativeRuntime.public_page_check(runtime,SimpleNamespace(query_string='',can_read_body=False))
        self.assertEqual(allowed.status,200)
        read.assert_awaited_once_with('https://www.iana.org/help/example-domains')
        read_file.assert_awaited_once_with('https://www.rfc-editor.org/rfc/rfc2606.txt')


class NativePublicFileTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_typed_same_origin_command_uses_public_text_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            event=SimpleNamespace(unified_msg_origin='fixture:FriendMessage:41312',
                message_obj=SimpleNamespace(message_id='-30',raw_message={'message_type':'private','user_id':'41312'}))
            scope=CommandAttachmentScope(folder,'registered_fixture')
            fetch=AsyncMock(return_value=b'report data\n')
            send=AsyncMock(return_value={'message_id':'-31'})
            sink=CommandReplySink(event,send,scope,public_fetch=fetch)
            chain=MessageChain([File(name='report.txt',url='https://example.com/report.txt')])
            for ref in (MessageChain([File(name='report.html',url='https://example.com/report.txt')]),):
                with self.assertRaises(UnsupportedCommandReply): await sink.send_original(ref)
            with self.assertRaises(UnsupportedCommandReply): await sink.send_to(chain,'private','41313')
            with self.assertRaises(UnsupportedCommandReply): await ReplyMaterial(scope,event).batches(chain)
            fetch.assert_not_awaited();send.assert_not_awaited()
            await sink.send_original(chain)
            self.assertEqual(fetch.await_count,1)
            self.assertEqual(send.await_args.args[2]['message'],[{'type':'file','data':{
                'name':'report.txt','file':'base64://'+base64.b64encode(b'report data\n').decode('ascii')}}])
