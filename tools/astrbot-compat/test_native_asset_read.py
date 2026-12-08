# SPDX-License-Identifier: AGPL-3.0-or-later
import base64
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.core.platform.astr_message_event import current_message_event
from native_inbound_components import sdk_attachment_result
from native_onebot import VerifiedOneBotApi


class Event:
    _execution_active=True
    def __init__(self): self.paths=[]
    def track_temporary_local_file(self,path): self.paths.append(path)


def example():
    data=b'ID3fixture-mp3'
    return {'type':'record','ext':'mp3','size':len(data),'base64':base64.b64encode(data).decode(),
        'name':'authorized fixture','path':'C:/raw-path-never-used'}


class AssetReadTests(unittest.IsolatedAsyncioTestCase):
    async def test_standard_api_uses_the_live_event_scope_and_mints_its_own_file(self):
        event=Event();path='E:/component-temp/own-asset.mp3'
        files=SimpleNamespace(make=Mock(return_value=SimpleNamespace(file_=path)))
        binding=SimpleNamespace(lease='lease',read=AsyncMock(return_value=example()),event_read_scopes={event:('lease','reference')},
            runtime=SimpleNamespace(ingress=SimpleNamespace(media_files=files)))
        api=VerifiedOneBotApi(binding,'lease','11001')
        with self.assertRaises(ApiNotAvailable):
            await api.call_action('get_record',file='original opaque reference')
        marker=current_message_event.set(event)
        try:
            output=await api.call_action('get_record',file='original opaque reference',out_format='mp3')
            self.assertEqual(output['file'],path)
            self.assertEqual(output['url'],path)
            self.assertEqual(output['base64'],example()['base64'])
            binding.read.assert_awaited_once_with('lease','get_record',scope='reference',params={
                'file':'original opaque reference','out_format':'mp3'})
            self.assertEqual(event.paths,[path])
            async def return_after_disconnect(*_,**_kwargs):
                binding.lease='new-lease'
                return example()
            binding.read.side_effect=return_after_disconnect
            with self.assertRaises(ApiNotAvailable):
                await api.call_action('get_record',file='original opaque reference')
            self.assertEqual(files.make.call_count,1)
        finally:
            current_message_event.reset(marker)

    async def test_declared_type_size_and_format_cannot_escalate_into_a_file(self):
        files=SimpleNamespace(make=Mock())
        event=Event()
        self.assertIsNone(sdk_attachment_result('get_image',example(),files,event))
        self.assertIsNone(sdk_attachment_result('get_record',{**example(),'ext':'exe'},files,event))
        self.assertIsNone(sdk_attachment_result('get_record',{**example(),'size':9000},files,event))
        self.assertIsNone(sdk_attachment_result('get_file',{**example(),'type':[]},files,event))
        files.make.assert_not_called()


if __name__=='__main__':
    unittest.main()
