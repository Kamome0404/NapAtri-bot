# SPDX-License-Identifier: AGPL-3.0-or-later
"""Lossless, typed text view of the parent's already completed model call."""
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageChain
from astrbot.core.provider.entities import LLMResponse, TokenUsage

_MAX_SAFE_INTEGER = 9_007_199_254_740_991
_USAGE_FIELDS = ("input_other", "input_cached", "output")


def _safe_count(value):
    return type(value) is int and 0 <= value <= _MAX_SAFE_INTEGER


def final_response_usage(raw):
    """Project one accepted provider response using the same rules as the Node bridge."""
    if type(raw) is not dict:
        return None
    prompt, output, total, hit, miss, details = (raw.get(key) for key in (
        "prompt_tokens", "completion_tokens", "total_tokens", "prompt_cache_hit_tokens",
        "prompt_cache_miss_tokens", "prompt_tokens_details",
    ))
    if (not _safe_count(prompt) or not _safe_count(output) or not _safe_count(prompt + output)
            or total is not None and (not _safe_count(total) or total != prompt + output)
            or details is not None and type(details) is not dict):
        return None
    nested = details.get("cached_tokens") if details is not None else None
    if any(value is not None and (not _safe_count(value) or value > prompt) for value in (hit, miss, nested)):
        return None
    cached = hit if hit is not None else nested if nested is not None else prompt - miss if miss is not None else 0
    if (nested is not None and nested != cached) or (miss is not None and miss != prompt - cached):
        return None
    return {"input_other": prompt - cached, "input_cached": cached, "output": output}


def token_usage(value):
    """Build a fresh SDK object only from a complete, non-coerced wire sample."""
    if (type(value) is not dict or len(value) != len(_USAGE_FIELDS)
            or any(type(key) is not str for key in value)):
        return None
    counts = tuple(value.get(key) for key in _USAGE_FIELDS)
    if not all(map(_safe_count, counts)) or not _safe_count(sum(counts)):
        return None
    input_other, input_cached, output = counts
    return TokenUsage(input_other=input_other, input_cached=input_cached, output=output)


def model_response(text, usage=None):
    # The 4.30 SDK supports both the modern result chain and the old
    # completion_text property. Give each callback its own chain and usage.
    return LLMResponse(role="assistant", completion_text=text, result_chain=MessageChain(chain=[Plain(text=text)]),
                       usage=token_usage(usage))


def response_text(response, max_bytes):
    """A reply callback may edit literal text, not introduce tools or sends."""
    if (response.role != "assistant" or response.is_chunk or response.tools_call_name or response.tools_call_ids
            or response.tools_call_args or response.tools_call_extra_content):
        return None
    chain = response.result_chain
    if chain is not None:
        if not isinstance(chain, MessageChain) or not isinstance(chain.chain, list) or len(chain.chain) > 32:
            return None
        if any(not isinstance(row, Plain) or not isinstance(row.text, str) for row in chain.chain):
            return None
        value = "".join(row.text for row in chain.chain)
    else:
        value = response.completion_text
    if not isinstance(value, str) or "\x00" in value:
        return None
    try:
        return value if len(value.encode("utf-8")) <= max_bytes else None
    except UnicodeError:
        return None
