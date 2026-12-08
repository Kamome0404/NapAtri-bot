# SPDX-License-Identifier: AGPL-3.0-or-later
"""Original PersonaManager resolution without writing an installed profile."""
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from astrbot.core.db.po import Persona
from astrbot.core.persona_mgr import DEFAULT_PERSONALITY, PersonaManager
from native_selected_persona import resolve_voice


def config(selected):
    return {"agent": {"runtime": "astrbot", "config": {"persona": {"persona_id": selected}}}}


def event(session):
    return SimpleNamespace(unified_msg_origin=session, get_platform_name=lambda: "aiocqhttp")


class SelectedPersonaTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.sessions = {"onebot:GroupMessage:12345": "native-registered-style",
                         "onebot:GroupMessage:12347": "[%None]"}
        acm = SimpleNamespace(default_conf=config("default"), get_conf=lambda session: config(self.sessions.get(session, "default")))
        self.manager = PersonaManager(None, acm)
        self.manager.personas = [Persona(persona_id="default", system_prompt=DEFAULT_PERSONALITY["prompt"]),
                                 Persona(persona_id="native-registered-style", system_prompt="tone initial",
                                         begin_dialogs=["example input", "example reply"], tools=["do_not_authorize"],
                                         skills=["do_not_authorize_either"])]
        self.manager.get_v3_persona_data()
        self.overrides = patch("astrbot.core.persona_mgr.get_overrides", new_callable=AsyncMock, return_value={})
        self.overrides.start()
        self.addCleanup(self.overrides.stop)

    async def test_native_non_default_persona_is_projected_only_in_its_effective_session(self):
        context, state = await resolve_voice(self.manager, event("onebot:GroupMessage:12345"))
        self.assertEqual(state, "projected")
        self.assertIn("tone initial", context)
        self.assertIn("example reply", context)
        self.assertNotIn("native-registered-style", context)
        self.assertNotIn("do_not_authorize", context)
        self.assertEqual(await resolve_voice(self.manager, event("onebot:GroupMessage:12346")), ("", "unmodified_default"))
        self.assertEqual(await resolve_voice(self.manager, event("onebot:GroupMessage:12347")), ("", "not_selected"))
        self.manager.personas[1].system_prompt = "tone updated"
        self.manager.get_v3_persona_data()
        context, state = await resolve_voice(self.manager, event("onebot:GroupMessage:12345"))
        self.assertEqual(state, "projected")
        self.assertIn("tone updated", context)
        self.assertNotIn("tone initial", context)

    async def test_over_budget_persona_and_non_native_examples_are_not_interpreted(self):
        persona = self.manager.get_persona_v3_by_id("native-registered-style")
        persona["_begin_dialogs_processed"][1]["tool_calls"] = ["opaque"]
        context, state = await resolve_voice(self.manager, event("onebot:GroupMessage:12345"))
        self.assertEqual(state, "projected_without_examples")
        self.assertNotIn("opaque", context)
        persona["prompt"] = "字" * 9000
        self.assertEqual(await resolve_voice(self.manager, event("onebot:GroupMessage:12345")), ("", "unsupported_prompt"))


if __name__ == "__main__":
    unittest.main()
