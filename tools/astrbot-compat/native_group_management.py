# SPDX-License-Identifier: AGPL-3.0-or-later
"""OneBot group administration carried by the original command capability."""
from __future__ import annotations

import re
from contextlib import contextmanager
from contextvars import ContextVar

from aiocqhttp.exceptions import ApiNotAvailable

PROTOCOL = "napatri-onebot-group-management-v1"
ACTIONS = frozenset(("set_group_kick", "set_group_ban", "set_group_whole_ban"))
QQ = re.compile(r"[1-9][0-9]{4,19}\Z")
TOOL_ACTOR = ContextVar("napatri_registered_command_action", default=None)


class ManagementDenied(ApiNotAvailable):
    """No mutation was requested: the session or platform authority did not match."""


def valid_id(value):
    return type(value) in (str, int) and QQ.fullmatch(str(value)) is not None


def action_params(action, params):
    if action not in ACTIONS or not isinstance(params, dict) or not valid_id(params.get("group_id")):
        return None
    allowed = {"group_id"}
    out = {"group_id": str(params["group_id"])}
    if action != "set_group_whole_ban":
        if not valid_id(params.get("user_id")):
            return None
        allowed.add("user_id")
        out["user_id"] = str(params["user_id"])
    field, default = {
        "set_group_kick": ("reject_add_request", False),
        "set_group_ban": ("duration", 1800),
        "set_group_whole_ban": ("enable", True),
    }[action]
    value = params.get(field, default)
    if set(params) - (allowed | {field}) or type(value) is not type(default):
        return None
    if action == "set_group_ban" and not 0 <= value <= 2**53 - 1:
        return None
    return {**out, field: value}


def action_receipt(action, proof):
    return (action in ACTIONS and isinstance(proof, dict) and set(proof) == {"action", "retcode", "result"}
            and proof["action"] == action and type(proof["retcode"]) is int and proof["retcode"] == 0
            and (proof["result"] is None or type(proof["result"]) is dict and not proof["result"]))


@contextmanager
def registered_tool_actor(event, current):
    # A child task with the copied context loses the grant when the actual
    # tool call ends. Registration alone is not an independent group grant.
    active = True
    token = TOOL_ACTOR.set((event, lambda: active and current() is True))
    try:
        yield
    finally:
        active = False
        TOOL_ACTOR.reset(token)


def live_tool_actor(event):
    row = TOOL_ACTOR.get()
    return row is not None and row[0] is event and row[1]() is True
