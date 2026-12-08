# SPDX-License-Identifier: AGPL-3.0-or-later
"""Regression for the shared, already admitted wait text envelope."""
import unittest

from native_wait_hooks import wait_text


class NativeWaitSourceTests(unittest.TestCase):
    def test_typed_group_text_and_bot_mention_do_not_infer_broader_scope(self):
        at = {"type": "at", "data": {"qq": "12700"}}
        original = {"type": "text", "data": {"text": " 同批原文 "}}
        raw = {"message_type": "group", "message": [at, original]}
        self.assertEqual(wait_text(raw, "group", "12700"), " 同批原文 ")
        self.assertIsNone(wait_text(raw, "private", "12700"))
        self.assertIsNone(wait_text(raw, "group", "12800"))
        self.assertIsNone(wait_text({**raw, "message": [at, at, original]}, "group", "12700"))
        self.assertIsNone(wait_text({**raw, "message": [at]}, "group", "12700"))

    def test_no_command_quote_or_unknown_component_can_be_folded_by_this_lane(self):
        for message in ([{"type": "text", "data": {"text": "/tool"}}],
                        [{"type": "reply", "data": {"id": 20001}}],
                        [{"data": {"text": "missing type"}}],
                        [{"type": "text", "data": {"text": "a\x00b"}}]):
            self.assertIsNone(wait_text({"message_type": "group", "message": message}, "group", "12700"))


if __name__ == "__main__":
    unittest.main()
