# SPDX-License-Identifier: AGPL-3.0-or-later
"""Registry contract regression; no plugins installed or events sent to QQ."""
from types import SimpleNamespace
import unittest

from native_hook_registry import current_hook, message_entries, registered_hooks, waiting_instances


class Registry:
    def __init__(self, rows):
        self.rows = rows

    def get_handlers_by_event_type(self, phase):
        return [row for row in self.rows if row.event_type == phase]

    def get_handler_by_full_name(self, name):
        return next((row for row in self.rows if row.handler_full_name == name), None)


def entry(plugin_name, stage, *, enabled=True, active=True, platforms=(), reserved=False):
    owner = SimpleNamespace(name=plugin_name, plugin_id=f"community/{plugin_name}", reserved=reserved,
                            star_cls=object(), activated=active, support_platforms=platforms)
    callback = SimpleNamespace(event_type=stage, handler_module_path=plugin_name, handler_name="custom_entry",
                               handler_full_name=f"{plugin_name}.custom_entry", enabled=enabled)
    return callback, owner


class RegistryTests(unittest.TestCase):
    def test_unlisted_plugins_are_selected_by_phase_in_registry_order(self):
        for phase in ("request", "decoration", "done", "sent"):
            first = entry("unlisted_community_extension_A", phase, platforms=("AIOCQHTTP",))
            second = entry("unlisted_community_extension_B", phase)
            rows = [second, entry("unrelated_callback", "other"), first]
            registry = Registry([callback for callback, _ in rows])
            modules = {owner.name: owner for _, owner in rows}
            self.assertEqual(list(registered_hooks(registry, modules, phase)), [second, first])

    def test_scope_checks_do_not_turn_names_into_a_bridge_allowlist(self):
        rows = [entry("a", "request"), entry("b", "request", platforms=("all",)),
                entry("c", "request", platforms=("telegram",)), entry("d", "request", active=False),
                entry("e", "request", reserved=True), entry("f", "request", enabled=False)]
        registry = Registry([callback for callback, _ in rows])
        modules = {owner.name: owner for _, owner in rows}
        self.assertEqual(list(registered_hooks(registry, modules, "request")), rows[:2])
        self.assertEqual(list(registered_hooks(registry, modules, "request", {"disabled_plugins": ["a"]})), rows[1:2])
        self.assertEqual(list(registered_hooks(registry, modules, "request", {"plugin_set": ["a"]})), rows[:1])
        self.assertEqual(list(registered_hooks(registry, modules, "request", {"plugin_set": []})), [])

    def test_wait_participants_follow_live_sdk_owners_not_names_or_command_handlers(self):
        class Command:
            pass

        wait = entry("a_new_community_waiter", "wait")
        entry_hook = SimpleNamespace(**{**vars(wait[0]), "event_type": "entry", "handler_full_name": "owner.observe", "event_filters": []})
        command = SimpleNamespace(**{**vars(entry_hook), "handler_full_name": "owner.command", "event_filters": [Command()]})
        observer, unrelated = entry("another_normal_observer", "entry")
        observer.event_filters = []
        rows = [wait[0], entry_hook, command, observer]
        modules = {wait[1].name: wait[1], unrelated.name: unrelated}
        registry = Registry(rows)
        owners = waiting_instances(registered_hooks(registry, modules, "wait"))
        entries = lambda instances=None: list(message_entries(registry, modules, "entry", None,
                                                               command_filter_types=(Command,), instances=instances))
        self.assertEqual(entries(), [(entry_hook, wait[1]), (observer, unrelated)])
        self.assertEqual(entries(owners), [(entry_hook, wait[1])])
        wait[1].star_cls = object()
        self.assertEqual(entries(owners), [])

    def test_a_reloaded_plugin_cannot_reuse_the_old_callback_or_instance(self):
        handler, owner = entry("unlisted_keeper", "sent")
        registry, modules, old = Registry([handler]), {owner.name: owner}, owner.star_cls
        self.assertTrue(current_hook(registry, modules, handler, owner, old))
        owner.star_cls = object()
        self.assertFalse(current_hook(registry, modules, handler, owner, old))
        self.assertEqual(list(registered_hooks(registry, modules, "sent", instances={owner.plugin_id: old})), [])
        registry.rows.clear()
        self.assertFalse(current_hook(registry, modules, handler, owner, owner.star_cls))


if __name__ == "__main__":
    unittest.main()
