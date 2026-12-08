# SPDX-License-Identifier: AGPL-3.0-or-later
"""SDK-registered background ownership and effective configuration, no QQ sends."""
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageChain
from astrbot.core.star.context import Context
from astrbot.core.utils.plugin_scope import plugin_scope
from native_onebot import NapAtriOneBotAdapter
from native_session_send import PROTOCOL, ConfiguredSessionDelivery, configured_plugin, session_target


class ConfiguredSessionTests(unittest.TestCase):
    origin = "aiocqhttp-napatri-test:GroupMessage:12001"
    principal = "test/active_plugin"

    def setUp(self):
        self.rows = {self.origin: {"plugin_set": ["*"]}}
        # A regular SDK plugin need not contain any private config service.
        self.owner = SimpleNamespace(name="unlisted_scheduled_plugin",plugin_id=self.principal, activated=True,
                                     reserved=False, root_dir_name="test_package",support_platforms=["aiocqhttp"],
                                     star_cls=SimpleNamespace())

    def find(self, origin=None, caller=principal):
        return configured_plugin([self.owner],caller,self.origin if origin is None else origin,self.rows.get)

    def test_active_registration_and_exact_effective_session(self):
        self.assertIs(self.find(), self.owner)
        self.assertIsNone(self.find(caller=None))
        self.assertIsNone(self.find(caller="test/other"))
        self.assertIsNone(self.find(origin=self.origin.replace("12001", "12002")))
        self.rows[self.origin] = {"plugin_set": ["another_plugin"]}
        self.assertIsNone(self.find())
        self.rows[self.origin] = {"plugin_set": [self.owner.name]}
        self.assertIs(self.find(), self.owner)
        self.rows[self.origin]["disabled_plugins"] = [self.owner.name]
        self.assertIsNone(self.find())

    def test_stale_or_ambiguous_plugin_cannot_approve_a_session(self):
        self.assertIsNone(configured_plugin([self.owner,self.owner],self.principal,self.origin,self.rows.get))
        self.owner.activated = False
        self.assertIsNone(self.find())
        self.owner.activated = True
        self.owner.star_cls._terminating = True
        self.assertIsNone(self.find())
        self.owner.star_cls._terminating = False
        self.owner.support_platforms = ["telegram"]
        self.assertIsNone(self.find())
        self.owner.support_platforms = ["all"]
        self.assertIs(self.find(), self.owner)

    def test_native_group_isolation_keeps_the_exact_group_without_loosening_private_scope(self):
        self.assertEqual(session_target("GroupMessage","12001"),("group","12001"))
        self.assertEqual(session_target("GroupMessage","12002_12001"),("group","12001"))
        self.assertEqual(session_target("FriendMessage","12001"),("private","12001"))
        for bad in ("not-a-qq_12001","12001_12002_12003","12001/12002","12001_","12001 "):
            self.assertIsNone(session_target("GroupMessage",bad))
        self.assertIsNone(session_target("FriendMessage","12002_12001"))
        self.assertIsNone(session_target("OtherMessage","12001"))


class OfficialSdkDispatchTest(unittest.IsolatedAsyncioTestCase):
    async def test_context_send_supports_an_unknown_plugin_and_honors_the_current_profile(self):
        origin="aiocqhttp-napatri-test:GroupMessage:10002_12001"
        config={"plugin_set":["*"]}
        lookups,frames=[],[]
        plugin=SimpleNamespace(name="another_unlisted_plugin",plugin_id="fixture/ordinary",activated=True,
            reserved=False,root_dir_name="fixture-package",support_platforms=[],star_cls=SimpleNamespace())

        def get_conf(target):
            lookups.append(target)
            return config if target==origin else {"plugin_set":[]}

        async def emit(frame):
            frames.append(frame)
            delivery.receive({"id":frame["id"],"result":{"state":"confirmed","receipts":[{"message_id":"40101"}]}})

        qq=SimpleNamespace(send_json=emit)
        runtime=SimpleNamespace(descriptor={"configuredSessionProtocol":PROTOCOL},
            lifecycle=SimpleNamespace(astrbot_config_mgr=SimpleNamespace(get_conf=get_conf)))
        binding=SimpleNamespace(runtime=runtime,socket=qq,lease="lease",command_replies={},
            platform_is_ready=lambda socket,lease:socket is qq and lease=="lease")
        delivery=ConfiguredSessionDelivery(binding)
        runtime.session_delivery=delivery
        adapter=object.__new__(NapAtriOneBotAdapter)
        adapter._napatri_binding=binding
        adapter._napatri_lease="lease"
        adapter.meta=lambda:SimpleNamespace(id="aiocqhttp-napatri-test",name="aiocqhttp")
        binding.adapter=adapter
        context=SimpleNamespace(platform_manager=SimpleNamespace(platform_insts=[adapter]),get_config=lambda **_: {})
        chain=MessageChain(chain=[Plain(text="local test only")])
        with patch("astrbot.core.star.star.star_registry",[plugin]):
            with self.assertRaises(ApiNotAvailable):
                await Context.send_message(context,origin,chain)
            with plugin_scope(plugin.plugin_id):
                self.assertTrue(await Context.send_message(context,origin,chain))
                config["disabled_plugins"]=[plugin.name]
                with self.assertRaises(ApiNotAvailable):
                    await Context.send_message(context,origin,chain)
        self.assertEqual(len(frames),1)
        self.assertEqual(frames[0]["body"]["peer"],"12001")
        self.assertEqual(frames[0]["body"]["message_type"],"group")
        self.assertTrue(lookups and all(row==origin for row in lookups))
        self.assertEqual(delivery.receipts,1)


if __name__ == "__main__":
    unittest.main()
