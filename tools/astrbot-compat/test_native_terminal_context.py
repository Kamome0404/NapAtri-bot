# SPDX-License-Identifier: AGPL-3.0-or-later
from types import SimpleNamespace
import unittest

from native_terminal_context import terminal_text_rows


class TerminalTextRowsTests(unittest.TestCase):
    def test_original_assistant_survives_native_baseline_offset(self):
        request = SimpleNamespace(system_prompt="approved plugin instructions",
                                  contexts=[{"role": "user", "content": "temporary context"},
                                            {"role": "user", "content": ""}],
                                  prompt="current user text")
        reply = "**unmodified completion**"
        rows = terminal_text_rows(request, reply)
        offset = len(request.contexts) + int(bool(request.system_prompt)) + int(request.prompt is not None)
        self.assertEqual(rows[offset:], [{"role": "assistant", "content": reply}])
        self.assertEqual([row["role"] for row in rows], ["system", "user", "user", "user", "assistant"])
        self.assertEqual(rows[offset - 1]["content"], request.prompt)
        self.assertTrue(all(row["role"] != "tool" for row in rows))

    def test_without_any_additions_the_original_two_rows_remain(self):
        request = SimpleNamespace(system_prompt="", contexts=[], prompt="current")
        self.assertEqual(terminal_text_rows(request, "reply"), [
            {"role": "user", "content": "current"}, {"role": "assistant", "content": "reply"},
        ])


if __name__ == "__main__":
    unittest.main()
