# SPDX-License-Identifier: AGPL-3.0-or-later
"""Compatibility boundary tests, using the installed AstrBot SDK classes."""
import asyncio
import base64
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from aiocqhttp import Event
from aiocqhttp.exceptions import ActionFailed, ApiNotAvailable
from astrbot.core.message.components import At, AtAll, File, Forward, Image, Plain, Record, Reply, Unknown, Video
from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_platform_adapter import AiocqhttpAdapter
from astrbot.core.platform.message_type import MessageType

from native_inbound_components import materialized_part, media_payload, structured_message
from native_ingress import NativeIngress
from native_onebot import NativeOneBotBinding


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
    async def test_plain_at_survives_without_gateway_nickname_permission(self):
        class FixtureAdapter:
            bot = SimpleNamespace(call_action=AsyncMock(side_effect=ApiNotAvailable("no eager read")))
            convert_message = AiocqhttpAdapter._convert_handle_message_event

            @staticmethod
            def create_event(message):
                return SimpleNamespace(message_obj=message, unified_msg_origin="fixture:GroupMessage:12347",
                                       set_extra=Mock())

        socket = object()
        lifecycle = SimpleNamespace(astrbot_config_mgr=SimpleNamespace(get_conf=lambda _: {}),
                                    event_bus=SimpleNamespace(_apply_session_isolation=Mock()))
        bridge = NativeOneBotBinding(SimpleNamespace(descriptor={"account": "12345"}, socket=socket,
                                                    connected=True, lifecycle=lifecycle))
        bridge.adapter, bridge.socket, bridge.lease, bridge.verified = FixtureAdapter(), socket, "proof", True
        bridge.bind_event_read = Mock()
        packet = {"post_type": "message", "message_type": "group", "self_id": 12345, "group_id": 12347,
                  "message_id": 65432, "user_id": 12346, "sender": {"user_id": 12346}, "message": [
                      {"type": "at", "data": {"qq": "12345"}}, {"type": "text", "data": {"text": "hello"}}
                  ]}
        event = await bridge.plain_event({"lease": "proof", "packet": packet}, "group")
        self.assertEqual([type(part) for part in event.message_obj.message], [At, Plain])
        self.assertEqual(str(event.message_obj.message[0].qq), "12345")
        self.assertTrue(event.is_at_or_wake_command)
        bridge.adapter.bot.call_action.assert_not_awaited()
        packet["message"] = [{"type": "text", "data": {"text": "plain name only"}}]
        name = await bridge.plain_event({"lease": "proof", "packet": packet}, "group")
        self.assertEqual([type(part) for part in name.message_obj.message], [Plain])
        self.assertFalse(name.is_at_or_wake_command)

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
