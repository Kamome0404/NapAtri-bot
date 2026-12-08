# SPDX-License-Identifier: AGPL-3.0-or-later
"""Lossless, typed text view of the parent's already completed model call."""
from astrbot.core.message.components import Plain
from astrbot.core.message.message_event_result import MessageChain
from astrbot.core.provider.entities import LLMResponse


def model_response(text):
    # The 4.30 SDK supports both the modern result chain and the old
    # completion_text property. Give each callback its own mutable view.
    return LLMResponse(role="assistant", completion_text=text, result_chain=MessageChain(chain=[Plain(text=text)]))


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
