# SPDX-License-Identifier: AGPL-3.0-or-later
"""Project checked OneBot segments using AstrBot's own public components."""
from __future__ import annotations

import asyncio
import base64
import re
import tempfile
from pathlib import Path

from astrbot.core.message.components import ComponentTypes, AtAll, File, Image, Record, Unknown, Video
from astrbot.core.platform.astrbot_message import AstrBotMessage, Group, MessageMember
from astrbot.core.platform.message_type import MessageType
from astrbot.core.utils.astrbot_path import get_astrbot_root, get_astrbot_temp_path

PROTOCOL = "napatri-inbound-components-v1"
ACTION = "napatri_get_observed_media"
MAX_BYTES = 8 * 1024 * 1024
QQ = re.compile(r"[1-9][0-9]{4,19}\Z")
MID = re.compile(r"-?[1-9][0-9]{0,19}\Z")
FORWARD_ID = re.compile(r"[A-Za-z0-9+/=_.-]{1,512}\Z")
KIND = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
INVALID_NAME = re.compile(r'[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]')
ENCODED = re.compile(r"[A-Za-z0-9+/]+={0,2}\Z")
EXTENSIONS = {"image": ("png", "jpg", "gif", "webp"), "record": ("wav", "silk", "amr", "ogg", "mp3", "spx", "m4a", "flac", "wma"),
              "video": ("mp4", "webm"), "file": ("bin",)}


def name_of(value):
    return value if (isinstance(value, str) and 0 < len(value) <= 240 and value.strip()
                     and not INVALID_NAME.search(value) and value not in (".", "..")) else "QQ 文件"


def basic_part(kind, data):
    if kind == "text" and isinstance(data.get("text"), str) and len(data["text"]) <= 12000:
        return ComponentTypes[kind](text=data["text"])
    if kind == "at":
        qq = str(data.get("qq", ""))
        if qq == "all":
            return AtAll()
        if QQ.fullmatch(qq):
            return ComponentTypes[kind](qq=qq)
    if kind == "face" and type(data.get("id")) is int and 0 <= data["id"] <= 999999:
        return ComponentTypes[kind](id=data["id"])
    if kind == "reply" and MID.fullmatch(str(data.get("id", ""))):
        return ComponentTypes[kind](id=str(data["id"]))
    if kind == "forward" and FORWARD_ID.fullmatch(str(data.get("id", ""))):
        return ComponentTypes[kind](id=str(data["id"]))
    if kind == "image":
        return Image(file="")
    if kind == "record":
        return Record(file="")
    if kind == "video":
        return Video(file="")
    if kind == "file":
        return File(name=name_of(data.get("name")))
    if kind in ("dice", "rps", "shake"):
        return ComponentTypes[kind]()
    if kind == "unknown" and KIND.fullmatch(str(data.get("type", ""))):
        return Unknown(text=f"[OneBot:{data['type']}]")
    return None


def structured_message(packet, raw, account, peer, kind):
    """No eager lookup/open/download while deserializing a QQ message."""
    msg = AstrBotMessage()
    msg.type = MessageType.GROUP_MESSAGE if kind == "group" else MessageType.FRIEND_MESSAGE
    msg.self_id = account
    msg.message_id = str(packet["message_id"])
    msg.session_id = str(packet["group_id"]) if kind == "group" else peer
    msg.group = Group(msg.session_id) if kind == "group" else None
    sender = packet["sender"]
    label = sender.get("card") or sender.get("nickname")
    msg.sender = MessageMember(peer, str(label)[:120] if label else peer)
    msg.raw_message = raw
    msg.message = []
    texts = []
    for segment in packet["message"]:
        t, data = segment["type"], segment["data"]
        part = basic_part(t, data)
        if part is None:
            return None
        msg.message.append(part)
        if t == "text":
            texts.append(data["text"])
    msg.message_str = "".join(texts).strip()
    return msg


def media_payload(data, expected, budget):
    if not isinstance(data, dict) or data.get("type") != expected or data.get("ext") not in EXTENSIONS.get(expected, ()):
        return None
    encoded, size = data.get("base64"), data.get("size")
    if (type(size) is not int or not 0 < size <= min(MAX_BYTES, budget) or not isinstance(encoded, str)
            or len(encoded) != ((size + 2) // 3) * 4 or not ENCODED.fullmatch(encoded)):
        return None
    try:
        raw = base64.b64decode(encoded, validate=True)
    except ValueError:
        return None
    return (raw, data["ext"], name_of(data.get("name"))) if len(raw) == size else None


class VerifiedMediaFiles:
    """Only own files created in the existing AstrBot temp dir; no path RPC."""
    def __init__(self):
        self.files = {}

    def make(self, data, name, ext="bin"):
        if ext not in {value for group in EXTENSIONS.values() for value in group}:
            return None
        temp, base = Path(get_astrbot_temp_path()).resolve(), Path(get_astrbot_root()).resolve()
        if base not in temp.parents or len(self.files) >= 48:
            return None
        temp.mkdir(parents=True, exist_ok=True)
        if temp.resolve() != temp:
            return None
        built = None
        try:
            with tempfile.NamedTemporaryFile(prefix="napatri-observed-", suffix="." + ext, dir=temp, delete=False) as file:
                built = Path(file.name)
                file.write(data)
            self.files[built] = asyncio.get_running_loop().call_later(120, self.release, built)
            return File(name=name, file=str(built))
        except OSError:
            if built:
                built.unlink(missing_ok=True)
            return None

    def release(self, path):
        timer = self.files.pop(path, None)
        if timer:
            timer.cancel()
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass

    def close(self):
        for path in tuple(self.files):
            self.release(path)


def sdk_attachment_result(action, data, files, event):
    """Return a standard file handle created from verified source bytes here."""
    if not isinstance(data, dict):
        return None
    kind = data.get("type")
    expected = {"get_image": "image", "get_record": "record", "get_file": kind}.get(action)
    if not isinstance(kind, str) or expected is None or kind != expected or kind not in EXTENSIONS:
        return None
    verified = media_payload(data, kind, MAX_BYTES)
    if verified is None:
        return None
    raw, ext, name = verified
    label = f"qq-attachment.{ext}" if name == "QQ 文件" else name
    part = files.make(raw, label, ext)
    if part is None:
        return None
    if getattr(event, "_execution_active", False):
        event.track_temporary_local_file(part.file_)
    return {"file": part.file_, "url": part.file_, "file_name": label, "file_size": str(len(raw)), "base64": data["base64"]}


def materialized_part(kind, data, original, files, budget):
    checked = media_payload(data, kind, budget)
    if checked is None:
        return None, 0
    raw, ext, name = checked
    if kind == "file":
        part = files.make(raw, name if name != "QQ 文件" else original.name)
    else:
        codec = {"image": Image, "record": Record, "video": Video}[kind]
        part = codec(file="base64://" + data["base64"])
    return (part, len(raw)) if part is not None else (None, 0)
