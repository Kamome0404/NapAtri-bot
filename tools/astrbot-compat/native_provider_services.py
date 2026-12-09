# SPDX-License-Identifier: AGPL-3.0-or-later
"""Retain explicitly configured SDK services without leaking their configuration."""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass

from astrbot.core.provider.entities import ProviderType
from astrbot.core.provider.provider import (
    DecisionProvider, EmbeddingProvider, Provider, RerankProvider, STTProvider, TTSProvider,
)

PROTOCOL = "napatri-sdk-configured-models-v1"
GATEWAY_PROVIDER_ID = "napatri-chat"
NATIVE_KINDS = (
    (STTProvider, ProviderType.SPEECH_TO_TEXT),
    (TTSProvider, ProviderType.TEXT_TO_SPEECH),
    (EmbeddingProvider, ProviderType.EMBEDDING),
    (RerankProvider, ProviderType.RERANK),
    (DecisionProvider, ProviderType.DECISION),
    (Provider, ProviderType.CHAT_COMPLETION),
)


class ProviderConfigError(ValueError):
    pass


@dataclass(frozen=True)
class DeclaredService:
    identifier: str
    enabled: bool
    sdk_agent_runner: bool


def valid_id(value):
    return (isinstance(value, str) and 0 < len(value) <= 200 and value == value.strip()
            and not any(ord(char) < 32 or ord(char) == 127 for char in value))


def indexed_rows(rows, area):
    if not isinstance(rows, list):
        raise ProviderConfigError("AstrBot " + area + " configuration must be a list")
    result = {}
    for entry in rows:
        identity = entry.get("id") if isinstance(entry, dict) else None
        if not valid_id(identity) or identity in result:
            # Never echo input, URLs, models or credentials in this diagnostic.
            raise ProviderConfigError("AstrBot " + area + " contains an invalid or repeated ID")
        result[identity] = entry
    return result


def check_host_config(config):
    """Validate the original config only; the SDK remains its owner and loader."""
    if config.get("platform"):
        raise ProviderConfigError("NapAtri's plugin host must not start another IM platform")
    providers = indexed_rows(config.get("provider", []), "model service")
    sources = indexed_rows(config.get("provider_sources", []), "model source")
    planned = []
    for identity, provider in providers.items():
        if identity.casefold() == GATEWAY_PROVIDER_ID:
            raise ProviderConfigError("The internal NapAtri chat service ID is reserved")
        source_id = provider.get("provider_source_id", "")
        if source_id not in (None, "") and not valid_id(source_id):
            raise ProviderConfigError("An AstrBot model source reference is invalid")
        source = sources.get(source_id, {}) if source_id else {}
        # Mirrors only the SDK's enable/source precedence. No config is
        # rewritten and no credential or URL enters the bridge inventory.
        enabled = provider.get("enable", source.get("enable"))
        if type(enabled) is not bool:
            raise ProviderConfigError("An AstrBot model service must declare a boolean enable value")
        agent_runner = provider.get("provider_type", source.get("provider_type")) == "agent_runner"
        planned.append(DeclaredService(identity, enabled, agent_runner))
    return tuple(planned)


def configured_model_status(declarations, manager):
    """Report actual initialized SDK classes, not declared labels or test success."""
    instances = getattr(manager, "inst_map", {})
    loaded = Counter()
    disabled, unavailable, separate_runners = 0, 0, 0
    for service in declarations:
        if not service.enabled:
            disabled += 1
            continue
        if service.sdk_agent_runner:
            separate_runners += 1
            continue
        instance = instances.get(service.identifier)
        kind = next((tag for cls, tag in NATIVE_KINDS if isinstance(instance, cls)), None)
        if kind is None:
            unavailable += 1
        else:
            loaded[kind.value] += 1
    return {"protocol": PROTOCOL, "configured": len(declarations), "loaded": sum(loaded.values()),
            "loadedByType": dict(sorted(loaded.items())), "disabled": disabled, "unavailable": unavailable,
            "separateAgentRunners": separate_runners, "externalCallsVerified": False}


def preserve_default_chat(manager, provider):
    # The SDK's unspecified lookup can choose provider_insts[0], independently
    # of curr_provider_inst. Preserve that fallback without disabling by-ID or
    # explicitly selected native providers.
    manager.provider_insts[:] = [provider, *(item for item in manager.provider_insts if item is not provider)]
    manager.curr_provider_inst = provider
    manager.default_chat_provider_id = GATEWAY_PROVIDER_ID
