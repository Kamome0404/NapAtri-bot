# SPDX-License-Identifier: AGPL-3.0-or-later
"""Standard OneBot file actions borrow only the admitted command's writer."""
from __future__ import annotations

import base64
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from aiocqhttp.exceptions import ActionFailed, ApiNotAvailable
from astrbot.api.platform import AstrBotMessage, MessageMember, MessageType, PlatformMetadata
from astrbot.core.platform.astr_message_event import AstrMessageEvent, current_message_event, event_context
from astrbot.core.utils.plugin_scope import plugin_scope
from command_attachment import CommandAttachmentScope
from native_command_reply import (COMMAND_MODEL_READONLY, CommandReplySink, FILE_UPLOAD_PROTOCOL, GROUP_FILES_PROTOCOL,
                                  GROUP_FOLDER_CREATE_PROTOCOL, UnsupportedCommandReply)
from native_onebot import NativeOneBotBinding, VerifiedOneBotApi
from native_runtime import NativeRuntime


class NativeFileUploadTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        holder = tempfile.TemporaryDirectory(prefix="owned-command-file-")
        self.addCleanup(holder.cleanup)
        root = Path(holder.name).resolve()
        self.component_root = root
        owned = root / "data" / "plugin_data" / "registered_fixture"
        owned.mkdir(parents=True)
        self.report = owned / "report.txt"
        self.report.write_bytes(b"ready article notes\n")
        self.other = root / "other.txt"
        self.other.write_bytes(b"not plugin-owned")
        msg = SimpleNamespace(message_id="-901",raw_message={"message_type":"group","group_id":"71001","user_id":"95001"})
        self.event = MessageEvent(message_obj=msg,unified_msg_origin="test:GroupMessage:71001")
        self.port = AsyncMock(return_value={"file_id":"observed-opaque_handle/123"})
        scope = CommandAttachmentScope(root,"registered_fixture")
        self.folders_ready = False
        self.sink = CommandReplySink(self.event,self.port,scope,folder_upload=lambda:self.folders_ready)

    def args(self, **patches):
        return {"group_id":"71001","file":str(self.report),"name":"report.txt",**patches}

    async def test_sdk_owned_saved_file_travels_as_bytes_and_gets_only_a_file_id(self):
        result = await self.sink.send_action("upload_group_file",self.args(folder="/"))
        self.assertEqual(result,{"file_id":"observed-opaque_handle/123"})
        self.port.assert_awaited_once_with(1,"upload_group_file",{
            "group_id":"71001","name":"report.txt","upload_file":True,
            "file":"base64://"+base64.b64encode(self.report.read_bytes()).decode("ascii")})
        self.assertEqual(self.sink.confirmed,1)
        self.assertEqual(self.sink.proofs,[])  # no message receipt or fake model completion

    async def test_no_outside_paths_remote_urls_or_foreign_destination(self):
        for args in (self.args(group_id="71002"),self.args(file=str(self.other)),self.args(file="https://example.com/report.txt"),
                     self.args(folder_id="another-folder"),self.args(upload_file=False),self.args(name="..")):
            with self.assertRaises(UnsupportedCommandReply):
                await self.sink.send_action("upload_group_file",args)
        self.port.assert_not_awaited()

    async def test_status_only_or_duplicate_is_ambiguous_not_a_fallback_lane(self):
        self.port.side_effect=[{"file_id":"one-real-file"},{"file_id":"one-real-file"}]
        await self.sink.send_action("upload_group_file",self.args())
        with self.assertRaises(ApiNotAvailable):
            await self.sink.send_action("upload_group_file",self.args())
        with self.assertRaises(ApiNotAvailable):
            await self.sink.send_action("upload_group_file",self.args())
        self.assertEqual(self.port.await_count,2)
        self.assertEqual(self.sink.confirmed,1)

    async def test_observation_and_disabled_send_switch_cannot_obtain_file_upload(self):
        bound=SimpleNamespace(lease="fresh",file_upload_ready=True,command_replies={},notice_replies={})
        api=VerifiedOneBotApi(bound,"fresh","95002")
        token=current_message_event.set(self.event)
        try:
            with patch("native_onebot.read_limits",return_value={"commandSend":True}):
                with self.assertRaises(ApiNotAvailable):
                    await api.call_action("upload_group_file",**self.args())
            bound.command_replies[self.event]=self.sink
            with patch("native_onebot.read_limits",return_value={"commandSend":False}):
                with self.assertRaises(ApiNotAvailable):
                    await api.call_action("upload_group_file",**self.args())
            with patch("native_onebot.read_limits",return_value={"commandSend":True}):
                bound.file_upload_ready=False
                with self.assertRaises(ApiNotAvailable):
                    await api.call_action("upload_group_file",**self.args())
                bound.file_upload_ready=True
                self.assertIn("file_id",await api.call_action("upload_group_file",**self.args()))
            self.port.assert_awaited_once()
        finally:
            current_message_event.reset(token)

    async def test_group_folder_is_optional_and_only_borrows_the_current_original_writer(self):
        folder="/opaque_folder+one"
        with self.assertRaises(UnsupportedCommandReply):
            await self.sink.send_action("upload_group_file",self.args(folder=folder))
        self.folders_ready = True
        for params in (self.args(folder=folder,folder_id="/different"),self.args(folder="/../path"),
                       self.args(folder_id="https://example.invalid/other"),self.args(folder=folder,group_id="71002")):
            with self.assertRaises(UnsupportedCommandReply):
                await self.sink.send_action("upload_group_file",params)
        result = await self.sink.send_action("upload_group_file",self.args(folder_id=folder))
        self.assertEqual(result,{"file_id":"observed-opaque_handle/123"})
        self.port.assert_awaited_once_with(1,"upload_group_file",{
            "group_id":"71001","name":"report.txt","upload_file":True,"folder_id":folder,
            "file":"base64://"+base64.b64encode(self.report.read_bytes()).decode("ascii")})
        self.assertEqual(self.sink.proofs,[])

    async def test_group_files_read_cannot_use_offline_or_unnegotiated_sdk_context(self):
        lease, evidence = 'e'*32, 'f'*32
        outbound = []
        async def result_wire(frame):
            outbound.append(frame)
            bound.pending[frame['id']].set_result({'ok':True,'data':{'folders':[],'files':[]}})
        socket = SimpleNamespace(send_json=result_wire)
        runtime = SimpleNamespace(socket=socket,connected=True,descriptor={'commandFileProtocol':FILE_UPLOAD_PROTOCOL})
        bound = NativeOneBotBinding(runtime)
        bound.socket, bound.lease, bound.verified = socket, lease, True
        api = VerifiedOneBotApi(bound,lease,'95002')
        with self.assertRaises(ApiNotAvailable):
            await api.call_action('get_group_root_files',group_id=71001)
        token = current_message_event.set(self.event)
        try:
            bound.event_read_scopes[self.event] = (lease,evidence)
            with self.assertRaises(ApiNotAvailable):
                await api.call_action('get_group_root_files',group_id=71001)
            runtime.descriptor['groupFilesProtocol'] = GROUP_FILES_PROTOCOL
            self.assertTrue(bound.group_files_ready)
            self.assertEqual(await api.call_action('get_group_root_files',group_id=71001),{'folders':[],'files':[]})
            bound.event_read_scopes[self.event] = ('9'*32,evidence)
            with self.assertRaises(ApiNotAvailable):
                await api.call_action('get_group_root_files',group_id=71001)
        finally:
            current_message_event.reset(token)
        self.assertEqual(len(outbound),1)
        self.assertEqual({k:v for k,v in outbound[0].items() if k!='id'}, {'kind':'onebot_read','lease':lease,
            'action':'get_group_root_files','scope':evidence,'params':{'group_id':71001}})
        self.assertEqual(bound.group_file_reads,1)

    async def test_real_sdk_group_command_owns_create_without_claiming_a_chat_reply(self):
        lease='b'*32
        packet={'message_type':'group','self_id':'95002','user_id':'95001','group_id':'71001','message_id':'12341'}
        msg=AstrBotMessage();msg.type=MessageType.GROUP_MESSAGE;msg.group_id=packet['group_id']
        msg.message_id=packet['message_id'];msg.self_id=packet['self_id'];msg.sender=MessageMember(packet['user_id'],'fixture')
        msg.raw_message=packet;msg.message=[]
        event=AstrMessageEvent('/fixture',msg,PlatformMetadata('aiocqhttp','fixture','fixture-id'),packet['group_id'])
        owner=SimpleNamespace(name='fixture',plugin_id='fixture/mkdir',root_dir_name='fixture',star_cls=object(),
                              activated=True,reserved=False,support_platforms=['aiocqhttp'])
        config={'plugin_set':['*']}
        frames=[]
        acks=[{'state':'rejected','retcode':116},{'state':'confirmed','data':{'folder_id':'/actual_new_directory'}},
              {'state':'unconfirmed'}]
        async def send(frame):
            frames.append(frame)
            binding.command_pending[frame['id']].set_result(acks.pop(0))
        socket=SimpleNamespace(send_json=send)
        lifecycle=SimpleNamespace(astrbot_config_mgr=SimpleNamespace(get_conf=lambda _:config))
        runtime=SimpleNamespace(connected=True,socket=socket,lifecycle=lifecycle,descriptor={'account':packet['self_id'],
            'commandFileProtocol':FILE_UPLOAD_PROTOCOL,'groupFilesProtocol':GROUP_FILES_PROTOCOL,
            'groupFolderCreateProtocol':GROUP_FOLDER_CREATE_PROTOCOL})
        binding=NativeOneBotBinding(runtime)
        binding.socket,binding.lease,binding.verified=socket,lease,True
        binding.platform_is_ready=lambda s,l:binding.verified and binding.current(s,l)
        writer=binding.open_command_reply(event,{'lease':lease,'replyTicket':'a'*32,'packet':packet},component_root=self.component_root,plugin=owner)
        self.assertIsNotNone(writer)
        api=VerifiedOneBotApi(binding,lease,packet['self_id'])
        async def create(name='手帐',group='71001'):
            return await api.call_action('create_group_file_folder',group_id=group,name=name,parent_id='/')
        with patch('native_onebot.read_limits',return_value={'commandSend':True}),event_context(event):
            with plugin_scope('wrong/instance'):
                with self.assertRaises(UnsupportedCommandReply):
                    await create()
            with plugin_scope(owner.plugin_id):
                with self.assertRaises(UnsupportedCommandReply):
                    await create(group='71002')
                token=COMMAND_MODEL_READONLY.set(True)
                try:
                    with self.assertRaises(ApiNotAvailable):
                        await create()
                finally:
                    COMMAND_MODEL_READONLY.reset(token)
                with self.assertRaises(ActionFailed) as rejected:
                    await create()
                self.assertEqual(rejected.exception.retcode,116)
                self.assertFalse(writer.failed)
                self.assertEqual(await create(),{'folder_id':'/actual_new_directory'})
                self.assertEqual((writer.attempted,writer.confirmed,writer.proofs),(0,0,[]))
                self.assertFalse(event._has_send_oper)
                with self.assertRaises(ApiNotAvailable):
                    await create('未确认')
                self.assertTrue(writer.failed)
                with self.assertRaises(UnsupportedCommandReply):
                    await create('未确认')
        self.assertEqual([frame['sequence'] for frame in frames],[1,2,3])
        self.assertEqual([frame['params'] for frame in frames],[{'group_id':'71001','parent_id':'/','name':v} for v in ('手帐','手帐','未确认')])
        self.assertEqual((binding.folder_create_receipts,binding.confirmed_sends,binding.command_file_receipts),(1,0,0))

    def test_capability_is_opt_in_on_the_bot_runtime_not_a_gateway_brand(self):
        older={"kind":"hello","protocol":"napatri-runtime-v1","role":"fixture","account":"95002","model":"configured"}
        self.assertIsNone(NativeRuntime.valid_descriptor(older)["commandFileProtocol"])
        self.assertEqual(NativeRuntime.valid_descriptor({**older,"commandFileProtocol":FILE_UPLOAD_PROTOCOL})["commandFileProtocol"],FILE_UPLOAD_PROTOCOL)
        self.assertIsNone(NativeRuntime.valid_descriptor({**older,"groupFilesProtocol":GROUP_FILES_PROTOCOL})["groupFilesProtocol"])
        self.assertEqual(NativeRuntime.valid_descriptor({**older,"commandFileProtocol":FILE_UPLOAD_PROTOCOL,
            "groupFilesProtocol":GROUP_FILES_PROTOCOL})["groupFilesProtocol"],GROUP_FILES_PROTOCOL)
        self.assertIsNone(NativeRuntime.valid_descriptor({**older,"groupFolderCreateProtocol":GROUP_FOLDER_CREATE_PROTOCOL})["groupFolderCreateProtocol"])
        self.assertEqual(NativeRuntime.valid_descriptor({**older,"commandFileProtocol":FILE_UPLOAD_PROTOCOL,
            "groupFilesProtocol":GROUP_FILES_PROTOCOL,"groupFolderCreateProtocol":GROUP_FOLDER_CREATE_PROTOCOL})["groupFolderCreateProtocol"],GROUP_FOLDER_CREATE_PROTOCOL)


class MessageEvent(SimpleNamespace):
    __hash__ = object.__hash__
