# SPDX-License-Identifier: AGPL-3.0-or-later
"""The native request and observed tool result used by confirmed terminal callbacks."""
from dataclasses import dataclass

TOOL_TERMINAL_PROTOCOL = "napatri-sdk-confirmed-tool-terminal-v1"


@dataclass(frozen=True, slots=True)
class TerminalToolStep:
    proof: str
    call_id: str
    name: str
    arguments: str
    result: str

    def rows(self):
        # Only bridge-observed call fields and the actual tool text. Original
        # provider reasoning and the host's private view never enter this DTO.
        return [{"role":"assistant", "content":None, "tool_calls":[{"type":"function", "id":self.call_id,
                    "function":{"name":self.name,"arguments":self.arguments}}]},
                {"role":"tool","tool_call_id":self.call_id,"content":self.result}]


def request_text_rows(request):
    """Native projected request baseline, not the parent's private view."""
    rows = []
    if request.system_prompt:
        rows.append({"role": "system", "content": request.system_prompt})
    # The text request projector already verified roles and literal content.
    # Preserve even empty slots because the original SDK counts them.
    rows.extend({"role": block["role"], "content": block["content"]} for block in request.contexts)
    if request.prompt is not None:
        rows.append({"role": "user", "content": request.prompt})
    return rows


def terminal_text_rows(request, model_text, tool_step=None):
    """Append the observed tool pair, if any, and the raw model completion."""
    runtime = tool_step.rows() if tool_step is not None else []
    return [*request_text_rows(request), *runtime, {"role": "assistant", "content": model_text}]
