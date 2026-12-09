# SPDX-License-Identifier: AGPL-3.0-or-later
"""SDK conversation reads borrow the original source, not its database."""
import asyncio
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from astrbot.core.conversation_mgr import ConversationManager
from astrbot.core.db.po import Conversation
from astrbot.core.platform.astr_message_event import current_message_event
from astrbot.core.utils.plugin_scope import plugin_scope
from native_conversation_view import PluginConversationView, validate_history, view_id
from plain_request_hooks import NativePlainRequestHooks, event_identity
from test_native_entry_result import Event

ORIGIN = 'fixture:FriendMessage:12346'
HISTORY = [{'role': 'user', 'content': 'same contact original'}, {'role': 'assistant', 'content': 'real acknowledged reply'}]


class ReadOnlyView(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.manager = ConversationManager.__new__(ConversationManager)
        self.event = Event('20321')
        self.event.unified_msg_origin = ORIGIN
        self.event.get_platform_id = lambda: 'fixture'
        self.original = self.manager.get_curr_conversation_id = AsyncMock(return_value=None)
        self.original_read = self.manager.get_conversation = AsyncMock(return_value=None)
        self.saved_update = AsyncMock(return_value=None)

        async def update_conversation(unified_msg_origin, conversation_id=None, history=None, title=None):
            await self.saved_update(unified_msg_origin,conversation_id=conversation_id,history=history,title=title)

        self.manager.update_conversation = update_conversation
        self.view = PluginConversationView(self.manager)
        self.authority = AsyncMock(return_value=True)
        self.history, self.digest = validate_history(HISTORY)

    async def test_current_isolated_original_sdk_shape_and_copied_task_cannot_keep_it(self):
        finish = asyncio.Event()
        token = current_message_event.set(self.event)
        try:
            with plugin_scope('author/independent'), self.view.open(self.event,self.history,self.authority):
                cid = await self.manager.get_curr_conversation_id(ORIGIN)
                self.assertTrue(view_id(cid))
                self.assertIsNone(await self.manager.get_conversation('other',cid,True))
                conversation = await self.manager.get_conversation(ORIGIN,cid,True)
                self.assertIsInstance(conversation,Conversation)
                self.assertEqual((conversation.user_id,conversation.platform_id),(ORIGIN,'fixture'))
                self.assertEqual(json.loads(conversation.history),HISTORY)
                conversation.history='new fake text'
                self.assertEqual(await self.manager.get_human_readable_context(ORIGIN,cid,1,1),(['User: same contact original'],2))
                with self.assertRaisesRegex(ValueError,'read-only'):
                    await self.manager.update_conversation(ORIGIN,conversation_id=cid,history=[])
                await self.manager.update_conversation(ORIGIN,title='still the original API')
                self.saved_update.assert_awaited_once_with(ORIGIN,conversation_id=None,history=None,title='still the original API')
                async def late():
                    await finish.wait()
                    return await self.manager.get_conversation(ORIGIN,cid,True)
                child=asyncio.create_task(late())
            finish.set()
            self.assertIsNone(await child)
            self.assertIsNone(await self.manager.get_conversation(ORIGIN,cid,True))
        finally:
            current_message_event.reset(token)
        self.original_read.assert_not_awaited()
        self.assertEqual(self.view.status()['reads'],2)

    async def test_official_selection_has_priority_and_revoke_before_read_goes_empty(self):
        token=current_message_event.set(self.event)
        try:
            with plugin_scope('fixture/reader'), self.view.open(self.event,self.history,self.authority):
                self.original.return_value='real-sdk-current-id'
                self.assertEqual(await self.manager.get_curr_conversation_id(ORIGIN),'real-sdk-current-id')
                await self.manager.get_conversation(ORIGIN,'real-sdk-current-id')
                self.original_read.assert_awaited_once_with(ORIGIN,'real-sdk-current-id',False)
                self.original.return_value=None
                cid=await self.manager.get_curr_conversation_id(ORIGIN)
                self.assertTrue(view_id(cid))
                self.authority.return_value=False
                self.assertIsNone(await self.manager.get_conversation(ORIGIN,cid))
        finally:
            current_message_event.reset(token)

    async def test_native_request_attests_history_hash_and_source_and_does_not_share_raw_metadata(self):
        socket,lease=object(),'1'*32
        scope='2'*32
        onebot=SimpleNamespace(platform_is_ready=lambda s,l: (s,l)==(socket,lease),event_read_scopes={self.event:(lease,scope)})
        attestation=AsyncMock(return_value=True)
        lane=NativePlainRequestHooks(SimpleNamespace(onebot=onebot,conversation_view=self.view,ingress=SimpleNamespace(retention_current=attestation)))
        identity=event_identity(self.event)
        deadline=asyncio.get_running_loop().time()+2
        token=current_message_event.set(self.event)
        try:
            with plugin_scope('fixture/reader'), lane.conversation_scope(self.event,{'readScope':scope},{'scope':'3'*32,'history':HISTORY},socket,lease,identity,deadline):
                cid=await self.manager.get_curr_conversation_id(ORIGIN)
                self.assertTrue(view_id(cid))
                attestation.assert_awaited_once_with(socket,lease,'3'*32,conversation_view=[scope,identity[2],identity[3],identity[1],self.digest])
                onebot.event_read_scopes.clear()
                self.assertIsNone(await self.manager.get_conversation(ORIGIN,cid))
                self.assertEqual(attestation.await_count,1)
        finally:
            current_message_event.reset(token)

    async def test_group_view_rechecks_the_actor_even_if_native_umo_is_shared(self):
        origin = 'fixture:GroupMessage:12349'
        self.event.unified_msg_origin = origin
        self.event.is_private_chat = lambda:False
        self.event.get_group_id = lambda:'12349'
        self.event.get_message_type = lambda:'group'
        peer = ['12346']
        self.event.get_sender_id = lambda:peer[0]
        socket, lease, scope = object(), '1'*32, '2'*32
        onebot = SimpleNamespace(platform_is_ready=lambda s,l: (s,l)==(socket,lease), event_read_scopes={self.event:(lease,scope)})
        attestation = AsyncMock(return_value=True)
        lane = NativePlainRequestHooks(SimpleNamespace(onebot=onebot, conversation_view=self.view,
            ingress=SimpleNamespace(retention_current=attestation)))
        identity = event_identity(self.event)
        cutoff = asyncio.get_running_loop().time()+2
        token = current_message_event.set(self.event)
        try:
            with plugin_scope('fixture/group-reader'), lane.conversation_scope(self.event,{'readScope':scope},
                    {'scope':'3'*32,'history':HISTORY,'bindGroup':True},socket,lease,identity,cutoff):
                cid = await self.manager.get_curr_conversation_id(origin)
                self.assertTrue(view_id(cid))
                attestation.assert_awaited_once_with(socket,lease,'3'*32,conversation_view=[scope,identity[2],'12346','12349',identity[1],self.digest])
                peer[0] = '12347'
                self.assertIsNone(await self.manager.get_conversation(origin,cid))
                self.assertEqual(attestation.await_count,1)
        finally:
            current_message_event.reset(token)

    def test_text_pair_shape_rejects_prompt_or_unproven_tool_messages(self):
        for value in ([{'role':'system','content':'not eligible'},HISTORY[1]],
                      [HISTORY[0],{**HISTORY[1],'tool_calls':[]}],
                      [HISTORY[0],{'role':'assistant','content':'\0'}],HISTORY[:1],
                      [HISTORY[0],{'role':'assistant','content':'x'*12001}]):
            self.assertIsNone(validate_history(value))
