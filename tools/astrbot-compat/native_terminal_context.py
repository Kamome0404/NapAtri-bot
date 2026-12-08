# SPDX-License-Identifier: AGPL-3.0-or-later
"""The native text request baseline used by confirmed terminal callbacks."""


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


def terminal_text_rows(request, model_text):
    """Append the actual raw model completion to the native text baseline."""
    return [*request_text_rows(request), {"role": "assistant", "content": model_text}]
