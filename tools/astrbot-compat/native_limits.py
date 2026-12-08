# SPDX-License-Identifier: AGPL-3.0-or-later
"""User-visible send boundaries for the optional AstrBot bridge.

Defaults are the behavior before this panel existed: observed-event sends are
denied; configured background, command and notice sends are allowed. The file
is written by NapAtri's WebUI and read at send time, so a toggle applies
without restarting the plugin host.
"""
from __future__ import annotations

import json
from pathlib import Path

DEFAULTS = {
    "eventSend": False,
    "backgroundSend": True,
    "commandSend": True,
    "noticeSend": True,
}


def limits_path():
    # tools/astrbot-compat/native_limits.py -> <install>/bot/data/astrbot-compat/limits.json
    return Path(__file__).resolve().parents[2] / "bot" / "data" / "astrbot-compat" / "limits.json"


def read_limits():
    values = dict(DEFAULTS)
    try:
        raw = json.loads(limits_path().read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            for key, fallback in DEFAULTS.items():
                if type(raw.get(key)) is bool:
                    values[key] = raw[key]
    except (OSError, ValueError, TypeError):
        pass
    return values
