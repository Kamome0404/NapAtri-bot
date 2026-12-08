# SPDX-License-Identifier: AGPL-3.0-or-later
"""Project plugin-owned attachments to bytes without forwarding filesystem paths."""
from __future__ import annotations

import base64
import os
import re
import stat
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import url2pathname

MAX_BYTES = 8 * 1024 * 1024
BASE64 = re.compile(r"[A-Za-z0-9+/]+={0,2}\Z")
RESERVED = re.compile(r"(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|\Z)", re.IGNORECASE)


class AttachmentError(ValueError):
    pass


def basename(name):
    if (not isinstance(name, str) or not name or name != name.strip() or name.endswith(".")
            or len(name.encode("utf-8", errors="replace")) > 230
            or any(ord(char) < 32 or ord(char) == 127 or char in '/\\:<>"|?*' or char in "\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069" for char in name)
            or name in (".", "..") or RESERVED.match(name)):
        raise AttachmentError("Attachment name is not a portable filename")
    return name


def _path(reference):
    if not isinstance(reference, str) or not reference or len(reference) > 4096 or "\x00" in reference:
        raise AttachmentError("Invalid attachment reference")
    if reference.lower().startswith("file:"):
        parsed = urlsplit(reference)
        if parsed.netloc or parsed.query or parsed.fragment or not parsed.path.startswith("/"):
            raise AttachmentError("Only local file references are supported")
        reference = url2pathname(parsed.path)
    p = Path(reference)
    if (reference.startswith(("//", "\\\\")) or "://" in reference or ".." in p.parts
            or any(":" in part for part in p.parts[1 if p.anchor else 0:])
            or (p.drive and not p.is_absolute()) or len(p.parts) > 80):
        raise AttachmentError("Invalid local attachment path")
    return p if p.is_absolute() else Path.cwd() / p


def _reparse(info):
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & 0x400)


def _inline(reference, limit):
    data = reference[9:]
    if not data or len(data) > ((limit + 2) // 3) * 4 or len(data) % 4 or not BASE64.fullmatch(data):
        raise AttachmentError("Malformed or oversized prepared attachment")
    if len(data) // 4 * 3 - (len(data) - len(data.rstrip("="))) > limit:
        raise AttachmentError("Attachment exceeds the reply limit")
    return reference


class CommandAttachmentScope:
    def __init__(self, component_root, plugin_name, package_name=""):
        self.component = Path(component_root).resolve(strict=True)
        self.roots = []
        for area, name in (("plugin_data", plugin_name), ("plugins", package_name)):
            if not name:
                continue
            try:
                self.roots.append(self.component / "data" / area / basename(name))
            except AttachmentError:
                # Unknown metadata never grants wider roots.
                continue
        self.temp_roots = (self.component / "data" / "temp", self.component / "temp")

    def prepare(self, reference, *, name=None, exact_temp_files=(), max_bytes=MAX_BYTES):
        if not 0 < max_bytes <= MAX_BYTES:
            raise AttachmentError("Attachment budget exhausted")
        if isinstance(reference, str) and reference.startswith("base64://"):
            return _inline(reference, max_bytes), basename(name) if name is not None else None
        # Reject an outside path by its lexical location before probing it.
        try:
            source = _path(reference)
            allowed = any(source.is_relative_to(root) for root in self.roots)
            if not allowed and any(source.is_relative_to(root) for root in self.temp_roots):
                allowed = any(source == Path(item) for item in exact_temp_files if isinstance(item, (str, Path)))
            if not allowed:
                raise AttachmentError("Attachment must come from this plugin or this event's temporary files")
            visible_name = basename(name if name is not None else source.name)
            for path in (source, *source.parents):
                if not path.is_relative_to(self.component):
                    break
                if _reparse(path.lstat()):
                    raise AttachmentError("Linked attachment files are not supported")
            resolved = source.resolve(strict=True)
            if not resolved.is_relative_to(self.component) or resolved != source:
                raise AttachmentError("Attachment path changed during validation")
            before = resolved.stat()
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or not 0 < before.st_size <= max_bytes:
                raise AttachmentError("Attachment is not a bounded regular file")
            # Check the opened object, not just the name previously examined.
            with resolved.open("rb") as stream:
                opened = os.fstat(stream.fileno())
                stamp = lambda info: (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
                if _reparse(opened) or not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1 or stamp(opened) != stamp(before):
                    raise AttachmentError("Attachment changed while opening")
                data = stream.read(max_bytes + 1)
                if len(data) != opened.st_size or stamp(os.fstat(stream.fileno())) != stamp(opened):
                    raise AttachmentError("Attachment changed while reading")
        except AttachmentError:
            raise
        except (OSError, ValueError, TypeError) as error:
            raise AttachmentError("Attachment could not be read from its allowed location") from error
        return "base64://" + base64.b64encode(data).decode("ascii"), visible_name
