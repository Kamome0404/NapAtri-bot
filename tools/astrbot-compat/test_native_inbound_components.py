# SPDX-License-Identifier: AGPL-3.0-or-later
"""Compatibility boundary tests, using the installed AstrBot SDK classes."""
import asyncio
import base64
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from aiocqhttp import Event
from aiocqhttp.exceptions import ActionFailed
from astrbot.core.message.components import AtAll, File, Forward, Image, Plain, Record, Reply, Unknown, Video
from astrbot.core.platform.message_type import MessageType

from native_inbound_components import materialized_part, media_payload, structured_message
from native_ingress import NativeIngress


class ComponentTests(unittest.TestCase):
    def test_native_sdk_components_keep_the_real_shape_and_order(self):
        packet = {"post_type": "message", "message_type": "group", "self_id": 12345,
                  "message_id": -765, "user_id": 12346, "group_id": 12347,
                  "sender": {"user_id": 12346, "nickname": "fixture"}, "message": [
                      {"type": "reply", "data": {"id": "-764"}}, {"type": "at", "data": {"qq": "all"}},
                      {"type": "text", "data": {"text": "current only"}},
                      {"type": "image", "data": {"path": "C:/not-given-to-the-component"}},
                      {"type": "record", "data": {}}, {"type": "video", "data": {}},
                      {"type": "file", "data": {"name": "notes.txt"}}, {"type": "forward", "data": {"id": "merged-id"}},
                      {"type": "unknown", "data": {"type": "extension"}},
                  ]}
        raw = Event.from_payload(packet)
        message = structured_message(packet, raw, "12345", "12346", "group")
        self.assertEqual(message.type, MessageType.GROUP_MESSAGE)
        self.assertEqual((message.session_id, message.message_id, message.sender.user_id), ("12347", "-765", "12346"))
        self.assertIs(message.raw_message, raw)
        self.assertEqual(message.message_str, "current only")
        self.assertEqual([type(item) for item in message.message], [Reply, AtAll, Plain, Image, Record, Video, File, Forward, Unknown])
        self.assertEqual(message.message[0].chain, [])
        self.assertEqual(message.message[3].file, "")
        self.assertFalse(message.message[3].path)
        self.assertEqual(message.message[6].name, "notes.txt")

    def test_verified_bytes_do_not_take_paths_or_leave_type_contract(self):
        data = {"type": "record", "size": 8, "ext": "wav", "base64": base64.b64encode(b"testwav!").decode(), "path": "C:/secret"}
        part, size = materialized_part("record", data, Record(file=""), Mock(), 10)
        self.assertIsInstance(part, Record)
        self.assertEqual(size, 8)
        self.assertFalse(part.path)
        self.assertTrue(part.file.startswith("base64://"))
        self.assertIsNone(media_payload(data, "image", 10))
        self.assertIsNone(media_payload(data, "record", 7))
        self.assertIsNone(media_payload({**data, "ext": "exe"}, "record", 10))


class DispatchTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_notice_shape_is_dispatched_once_only_when_granted(self):
        pocket = SimpleNamespace(unified_msg_origin="qq:FriendMessage:12346")
        onebot = SimpleNamespace(notice_event=AsyncMock(return_value=pocket), current=lambda *_: True)
        ingress = NativeIngress(SimpleNamespace(onebot=onebot))
        ingress.observe = AsyncMock()
        ingress.notify = AsyncMock()
        raw = {"post_type": "notice", "notice_type": "friend_recall", "user_id": 12346, "message_id": -765}
        socket = object()
        await ingress.dispatch(socket, "lease", "notice1", {"packet": raw}, "notice")
        ingress.observe.assert_not_called()
        granted = {"packet": {**raw, "message_id": -766}, "noticeObservation": True, "observerGrant": True}
        await ingress.dispatch(socket, "lease", "notice2", granted, "notice")
        await asyncio.gather(*ingress.observer_tasks)
        ingress.observe.assert_awaited_once_with(socket, "lease", "notice2", pocket, "notice")
        await ingress.dispatch(socket, "lease", "notice3", granted, "notice")
        self.assertEqual(ingress.notices, 2)
        self.assertEqual(ingress.observe.await_count, 1)

    async def test_unavailable_bytes_keep_components_and_report_status(self):
        onebot = SimpleNamespace(read=AsyncMock(side_effect=ActionFailed({"retcode": -1})), current=lambda *_: True)
        ingress = NativeIngress(SimpleNamespace(onebot=onebot))
        ingress.retention_current = AsyncMock(return_value=True)
        image = Image(file="")
        extras = {"napatri_inbound_components": ("image",)}
        event = SimpleNamespace(message_obj=SimpleNamespace(message=[image]), get_extra=extras.get, set_extra=extras.__setitem__)
        self.assertTrue(await ingress.fill_media(object(), "lease", "token", event))
        self.assertEqual(extras["napatri_media_status"], {0: "unavailable"})
        self.assertEqual(ingress.media_unavailable, 1)
        self.assertIs(event.message_obj.message[0], image)


if __name__ == "__main__":
    unittest.main()
