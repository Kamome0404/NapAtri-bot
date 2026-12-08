# SPDX-License-Identifier: AGPL-3.0-or-later
"""Selection from AstrBot's official callback registry, independent of plugin names.

Only the caller chooses the native phase and the I/O contract it can serve.
Knowing a callback does not grant it a different phase or send authority.
"""
from __future__ import annotations


def _names(value):
    if isinstance(value, str):
        return {value}
    if isinstance(value, (list, tuple, set, frozenset)):
        return {item for item in value if isinstance(item, str)}
    return set()


def enabled_on_session(owner, config=None, platform="aiocqhttp"):
    if not owner or owner.reserved or not owner.activated or owner.star_cls is None:
        return False
    enabled = _names(config.get("plugin_set", ["*"]) if config is not None else ["*"])
    disabled = _names(config.get("disabled_plugins", []) if config is not None else [])
    if owner.name in disabled or ("*" not in enabled and owner.name not in enabled):
        return False
    platforms = {"all", platform.casefold()}
    # Only the verified aiocqhttp adapter has the NapAtri host alias.
    if platform.casefold() == "aiocqhttp":
        platforms.add("napatri")
    return (not owner.support_platforms
            or bool(platforms.intersection(item.casefold() for item in _names(owner.support_platforms))))


def registered_hooks(registry, modules, phase, config=None, *, platform="aiocqhttp", instances=None):
    for handler in registry.get_handlers_by_event_type(phase):
        owner = modules.get(handler.handler_module_path)
        if not handler.enabled or not enabled_on_session(owner, config, platform):
            continue
        if instances is not None and instances.get(owner.plugin_id) is not owner.star_cls:
            continue
        yield handler, owner


def message_entries(registry, modules, phase, config, *, command_filter_types, instances=None):
    """Commands retain their own admission. Other entries use native filters."""
    for handler, owner in registered_hooks(registry, modules, phase, config, instances=instances):
        if not any(isinstance(rule, command_filter_types) for rule in handler.event_filters):
            yield handler, owner


def waiting_instances(waiting):
    """Snapshot ownership from actual wait registration, not a plugin name."""
    return {owner.plugin_id: owner.star_cls for _, owner in waiting}


def current_hook(registry, modules, handler, owner, instance):
    return (instance is not None and owner.activated and not owner.reserved and owner.star_cls is instance
            and modules.get(handler.handler_module_path) is owner and handler.enabled
            and registry.get_handler_by_full_name(handler.handler_full_name) is handler)
