# SPDX-License-Identifier: AGPL-3.0-or-later
import base64
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from astrbot.core.agent.run_context import ContextWrapper
from astrbot.core.message.components import File
from astrbot.core.utils.plugin_scope import plugin_scope
from native_artifacts import ArtifactError, ArtifactWorkspace, MAX_BYTES, artifact_tools
from native_runtime import NativeRuntime


class ArtifactTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.allowed = True
        self.params = {'owner_name':'generic_fixture','owner_id':'fixture/registered','current':lambda: self.allowed}
        self.workspace = self.open_workspace()

    def open_workspace(self, scope='admitted session', **overrides):
        return ArtifactWorkspace(self.root,scope_key=scope,**{**self.params,**overrides})

    def test_owned_text_is_created_read_back_and_prepared_as_real_sdk_file(self):
        first=self.workspace.save('summary.md','line one\nline 二\n')
        self.assertEqual(first['state'],'saved')
        self.assertNotIn(str(self.root),json.dumps(first))
        again=self.open_workspace()
        self.assertEqual(again.read('summary.md',1,1)['text'],'line 二\n')
        part=again.attachment_file('summary.md')
        self.assertIsInstance(part,File)
        self.assertEqual(base64.b64decode(part.file_[9:]),'line one\nline 二\n'.encode())
        with self.assertRaises(ArtifactError):
            again.save('summary.md','overwrite')
        self.assertEqual(again.read('summary.md')['text'],'line one\nline 二\n')

    def test_other_owner_or_scope_never_reads_this_artifact(self):
        self.workspace.save('own.json','{}')
        for realm in (self.open_workspace('different session'),self.open_workspace(owner_id='fixture/other'),
                      self.open_workspace(owner_name='otro_fixture')):
            with self.assertRaises(ArtifactError): realm.read('own.json')
        self.allowed=False
        with self.assertRaises(ArtifactError): self.workspace.read('own.json')

    def test_unsafe_names_and_invalid_input_never_create_files(self):
        for name in ('../secret.txt','C:/anything.txt','//host/x.txt','alias.txt:evil','file:///data.txt','CON.txt','go.exe','run.html'):
            with self.subTest(name=name),self.assertRaises(ArtifactError):self.workspace.save(name,'x')
        with self.assertRaises(ArtifactError): self.workspace.save('big.txt','x'*(MAX_BYTES+1))
        with self.assertRaises(ArtifactError): self.workspace.save('nul.txt','x\0')
        self.assertEqual(list(self.root.iterdir()),[])

    def test_reparse_or_symlink_root_is_rejected_before_artifact_io(self):
        owner=self.root/'data'/'plugin_data'/'generic_fixture'
        owner.mkdir(parents=True)
        outside=self.root/'outside'
        outside.mkdir()
        with patch('native_artifacts._reparse',return_value=True):
            with self.assertRaises(ArtifactError):self.workspace.save('safe.txt','blocked')
        self.assertEqual(list(outside.iterdir()),[])
        self.assertEqual(list(owner.iterdir()),[])


class ScopedToolTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_sdk_toolset_uses_only_the_bound_context(self):
        with tempfile.TemporaryDirectory() as scratch:
            original=ContextWrapper(context=None)
            wrong=ContextWrapper(context=None)
            ws=ArtifactWorkspace(scratch,owner_name='generic_fixture',owner_id='fixture/registered',scope_key='admitted',current=lambda:True)
            toolset=artifact_tools(ws,original)
            writer=toolset.get_tool('astrbot_file_write_tool')
            reader=toolset.get_tool('astrbot_file_read_tool')
            self.assertEqual(json.loads(await writer.call(wrong,path='nice.txt',content='no'))['state'],'denied')
            self.assertEqual(json.loads(await writer.call(original,path='nice.txt',content='local text'))['state'],'saved')
            self.assertEqual(json.loads(await reader.call(original,path='nice.txt'))['text'],'local text')
            self.assertEqual(json.loads(await reader.call(wrong,path='nice.txt'))['state'],'denied')

    async def test_runtime_only_issues_tools_for_the_current_registered_owner(self):
        with tempfile.TemporaryDirectory() as scratch:
            owner=SimpleNamespace(star_cls=object(),plugin_id='fixture/registered',name='generic_fixture',activated=True,reserved=False)
            manager=SimpleNamespace(get_all_stars=lambda:[owner])
            runtime=SimpleNamespace(closing=False,lifecycle=SimpleNamespace(star_context=manager))
            run=ContextWrapper(context=SimpleNamespace(context=manager))
            with patch('native_runtime.get_astrbot_root',return_value=scratch):
                with self.assertRaises(ArtifactError): NativeRuntime.bind_artifact_tools(runtime,run,owner=owner,scope_key='admitted',authorized=lambda:True)
                with plugin_scope(owner.plugin_id):
                    _,tools=NativeRuntime.bind_artifact_tools(runtime,run,owner=owner,scope_key='admitted',authorized=lambda:True)
                    writer=tools.get_tool('astrbot_file_write_tool')
                    self.assertEqual(json.loads(await writer.call(run,path='sample.txt',content='allowed'))['state'],'saved')
                    owner.star_cls=object()
                    self.assertEqual(json.loads(await writer.call(run,path='other.txt',content='stale'))['state'],'denied')

    async def test_live_diagnostic_protocol_rejects_user_parameters(self):
        runtime=SimpleNamespace(closing=False,artifact_checks=0)
        denied=await NativeRuntime.artifact_check(runtime,SimpleNamespace(query_string='path=x',can_read_body=False))
        self.assertEqual(denied.status,400)
        self.assertEqual(runtime.artifact_checks,0)
