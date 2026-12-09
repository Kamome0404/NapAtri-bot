# SPDX-License-Identifier: AGPL-3.0-or-later
"""Plugin-scoped text artifacts using SDK tool shapes, without a computer runner."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import stat
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from astrbot.core.agent.tool import FunctionTool, ToolSet
from astrbot.core.message.components import File
from command_attachment import AttachmentError, CommandAttachmentScope, _reparse, basename

PROTOCOL = "napatri-scoped-artifacts-v1"
MAX_BYTES = 64 * 1024
MAX_FILES = 64
MAX_TOTAL = 2 * 1024 * 1024
WINDOW_CHARS = 12000
TEXT_SUFFIXES = frozenset((".txt", ".md", ".csv", ".json"))
WRITE_LOCK = threading.Lock()


class ArtifactError(ValueError):
    pass


def name_of(value):
    try:
        checked = basename(value)
    except AttachmentError as error:
        raise ArtifactError("Use a plain artifact filename, not a path") from error
    if Path(checked).suffix.lower() not in TEXT_SUFFIXES or len(checked.encode("utf-8")) > 160:
        raise ArtifactError("This workspace saves .txt, .md, .csv or .json artifacts")
    return checked


def file_stamp(info):
    return info.st_dev, info.st_ino


def text_bytes(content):
    if not isinstance(content, str) or not content or "\x00" in content or len(content) > MAX_BYTES:
        raise ArtifactError("Artifact must contain bounded UTF-8 text")
    try:
        raw = content.encode("utf-8")
    except UnicodeError as error:
        raise ArtifactError("Artifact text is not valid UTF-8") from error
    if len(raw) > MAX_BYTES:
        raise ArtifactError("Artifact exceeds the 64 KiB limit")
    return raw


class ArtifactWorkspace:
    """An explicitly issued scope, not an arbitrary filesystem root for a model."""
    def __init__(self, component_root, *, owner_name, owner_id, scope_key, current):
        if not isinstance(owner_id, str) or not owner_id or not isinstance(scope_key, str) or not 0 < len(scope_key) <= 512 or not callable(current):
            raise ArtifactError("An owned artifact workspace needs a live scope")
        self.root = Path(component_root).resolve(strict=True)
        self.owner = basename(owner_name)
        self.current = current
        key = hashlib.sha256(json.dumps([owner_id, scope_key], ensure_ascii=False).encode("utf-8")).hexdigest()[:32]
        self.parts = ("data", "plugin_data", self.owner, "napatri-artifacts", key)
        self.attachment = CommandAttachmentScope(self.root, self.owner)

    def check(self):
        if self.current() is not True:
            raise ArtifactError("The original artifact scope is no longer current")

    def directory(self, create=False):
        cursor = self.root
        for part in self.parts:
            cursor = cursor / part
            if create:
                try:
                    cursor.mkdir()
                except FileExistsError:
                    pass
            info = cursor.lstat()
            if _reparse(info) or not stat.S_ISDIR(info.st_mode) or cursor.resolve(strict=True) != cursor:
                raise ArtifactError("Linked or replaced artifact directories are not allowed")
        return cursor, file_stamp(info)

    @staticmethod
    def check_budget(folder, additional):
        count, size = 0, additional
        for entry in folder.iterdir():
            count += 1
            if count >= MAX_FILES:
                raise ArtifactError("Artifact workspace has reached its file limit")
            meta = entry.lstat()
            if _reparse(meta) or not stat.S_ISREG(meta.st_mode) or meta.st_nlink != 1:
                raise ArtifactError("Artifact workspace contains an unexpected entry")
            size += meta.st_size
            if size > MAX_TOTAL:
                raise ArtifactError("Artifact workspace has reached its storage limit")

    def save(self, name, content):
        filename, raw = name_of(name), text_bytes(content)
        with WRITE_LOCK:
            self.check()
            opened = None
            path = None
            try:
                home, home_stamp = self.directory(create=True)
                self.check_budget(home, len(raw))
                path = home / filename
                self.check()
                with path.open("xb") as file:
                    opened = os.fstat(file.fileno())
                    if (_reparse(opened) or not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1
                            or self.directory() != (home, home_stamp) or file_stamp(path.lstat()) != file_stamp(opened)):
                        raise ArtifactError("Artifact target changed during exclusive creation")
                    self.check()
                    file.write(raw)
                    file.flush()
                    os.fsync(file.fileno())
                    written = os.fstat(file.fileno())
                    if (written.st_size != len(raw) or self.directory() != (home, home_stamp)
                            or file_stamp(path.lstat()) != file_stamp(written) or _reparse(path.lstat())):
                        raise ArtifactError("Artifact write could not be confirmed")
                    self.check()
            except FileExistsError as error:
                raise ArtifactError("Artifact already exists; no overwrite was attempted") from error
            except (ArtifactError, OSError) as error:
                # Only roll back the partial file we created, never anything in
                # another directory or a name subsequently replaced by a caller.
                if path is not None and opened is not None:
                    try:
                        if (self.directory() == (home, home_stamp) and path.resolve(strict=True) == path
                                and not _reparse(path.lstat()) and file_stamp(path.lstat()) == file_stamp(opened)):
                            path.unlink()
                    except (ArtifactError, OSError):
                        pass
                if isinstance(error, ArtifactError):
                    raise
                raise ArtifactError("Artifact write could not be confirmed") from error
        return {"state": "saved", "name": filename, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}

    def read_bytes(self, name):
        filename = name_of(name)
        self.check()
        try:
            home, stamp = self.directory()
            payload, _ = self.attachment.prepare(str(home / filename), name=filename, max_bytes=MAX_BYTES)
            if self.directory() != (home, stamp):
                raise ArtifactError("Artifact directory changed while reading")
            raw = base64.b64decode(payload[9:], validate=True)
            if text_bytes(raw.decode("utf-8")) != raw:
                raise ArtifactError("Invalid text artifact")
        except (AttachmentError, ValueError, OSError) as error:
            raise ArtifactError("Artifact is missing, unsafe or not UTF-8 in this workspace") from error
        self.check()
        return raw

    def read(self, name, offset=0, limit=200):
        if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 500:
            raise ArtifactError("Invalid artifact read window")
        raw = self.read_bytes(name)
        rows = raw.decode("utf-8").splitlines(keepends=True)
        picked = "".join(rows[offset:offset + limit])
        return {"state": "read", "name": name, "text": picked[:WINDOW_CHARS], "totalLines": len(rows),
                "truncated": len(picked) > WINDOW_CHARS or offset + limit < len(rows), "untrusted": True}

    def attachment_file(self, name):
        """Inert File bytes only; the caller still needs a real platform sender."""
        raw = self.read_bytes(name)
        return File(name=name_of(name), file="base64://" + base64.b64encode(raw).decode("ascii"))


def result(data):
    return json.dumps(data, ensure_ascii=False)


@dataclass
class ScopedFileReadTool(FunctionTool):
    name: str = "astrbot_file_read_tool"
    description: str = "Read UTF-8 text from this plugin's authorized artifact workspace. Use a filename, not an absolute path."
    parameters: dict = field(default_factory=lambda: {"type":"object", "properties": {
        "path":{"type":"string"}, "offset":{"type":"integer","minimum":0}, "limit":{"type":"integer","minimum":1,"maximum":500},
    }, "required":["path"], "additionalProperties":False})
    workspace: Any = None
    original_context: Any = None

    async def call(self, context, path, offset=None, limit=None):
        if self.original_context is None or context is not self.original_context:
            return result({"state":"denied", "reason":"original scope required"})
        try:
            return result(await asyncio.to_thread(self.workspace.read,path,0 if offset is None else offset,200 if limit is None else limit))
        except ArtifactError as error:
            return result({"state":"denied", "reason":str(error)})


@dataclass
class ScopedFileWriteTool(FunctionTool):
    name: str = "astrbot_file_write_tool"
    description: str = "Save a new UTF-8 text artifact in this plugin's authorized workspace. Existing files are never overwritten."
    parameters: dict = field(default_factory=lambda: {"type":"object", "properties": {
        "path":{"type":"string"}, "content":{"type":"string"},
    }, "required":["path","content"], "additionalProperties":False})
    workspace: Any = None
    original_context: Any = None

    async def call(self, context, path, content):
        if self.original_context is None or context is not self.original_context:
            return result({"state":"denied", "reason":"original scope required"})
        try:
            return result(await asyncio.to_thread(self.workspace.save,path,content))
        except ArtifactError as error:
            return result({"state":"denied", "reason":str(error)})


def artifact_tools(workspace, context):
    """Issue SDK-compatible objects for this run only; don't register globally."""
    return ToolSet([ScopedFileReadTool(workspace=workspace,original_context=context),
                    ScopedFileWriteTool(workspace=workspace,original_context=context)])
