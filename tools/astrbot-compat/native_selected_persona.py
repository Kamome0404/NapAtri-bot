# SPDX-License-Identifier: AGPL-3.0-or-later
"""Read the native persona selected for this exact AstrBot message session."""
from __future__ import annotations

import json
from collections.abc import Mapping

from astrbot.core.persona_mgr import DEFAULT_PERSONALITY, SYSTEM_DEFAULT_PERSONA_ID

MAX_PERSONA_BYTES = 8_000
MAX_EXAMPLE_BYTES = 4_000


def literal(value):
    if not isinstance(value, str) or "\x00" in value:
        return None
    try:
        return value.strip().encode("utf-8")
    except UnicodeError:
        return None


def examples_for(persona):
    # Native dialogue examples are data, not real past messages. A model-only
    # projection must not put invented user/assistant turns into the ledger.
    rows = persona.get("_begin_dialogs_processed")
    if not isinstance(rows, list) or not rows:
        return "", False
    accepted = []
    if len(rows) > 16 or len(rows) % 2:
        return "", True
    for index, row in enumerate(rows):
        role = "assistant" if index % 2 else "user"
        if (not isinstance(row, dict) or set(row) - {"role", "content", "_no_save"}
                or row.get("role") != role or row.get("_no_save", True) is not True):
            return "", True
        part = literal(row.get("content"))
        if not part or len(part) > MAX_EXAMPLE_BYTES:
            return "", True
        accepted.append({"role": role, "content": row["content"]})
    encoded = json.dumps(accepted, ensure_ascii=False, separators=(",", ":"))
    if len(encoded.encode("utf-8")) > MAX_EXAMPLE_BYTES:
        return "", True
    return encoded, False


async def resolve_voice(manager, event):
    """Return supplemental persona text and a bounded, non-identifying status."""
    if not callable(getattr(manager, "resolve_selected_persona", None)):
        return "", "unavailable"
    selected, persona, _ = await manager.resolve_selected_persona(
        umo=event.unified_msg_origin, platform_name=event.get_platform_name(),
    )
    if (not selected or not isinstance(persona, Mapping) or persona.get("name") != selected):
        return "", "not_selected"
    prompt = persona.get("prompt")
    example, omitted = examples_for(persona)
    if selected == SYSTEM_DEFAULT_PERSONA_ID and prompt == DEFAULT_PERSONALITY["prompt"] and not example:
        return "", "unmodified_default"
    raw = literal(prompt)
    if (raw is None and prompt is not None) or (raw is not None and len(raw) > MAX_PERSONA_BYTES):
        return "", "unsupported_prompt"
    if not raw and not example:
        return "", "unsupported_examples" if omitted else "empty"
    # Never grant a model, tool, skill, permission or another session from a
    # persona. The configured NapAtri identity remains the parent context.
    payload = {"补充人设": prompt.strip() if raw else ""}
    if example:
        payload["虚构对话示例"] = json.loads(example)
    text = ("以下为本会话在 AstrBot 官方配置中选中的额外人设资料。仅在和亚托莉原角色、真实身份、授权、"
            "寻址及当前交流一致时参考。示例不是实际经历，不含工具或行为授权。\n"
            + json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    return text, "projected_without_examples" if omitted else "projected"
