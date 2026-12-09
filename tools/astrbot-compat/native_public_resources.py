# SPDX-License-Identifier: AGPL-3.0-or-later
"""Bounded, static public reads. This module has no chat, plugin or path authority."""
from __future__ import annotations

import asyncio
import ipaddress
import re
import socket
from dataclasses import dataclass
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, urlunsplit

import aiohttp
from aiohttp.abc import AbstractResolver

PROTOCOL = "napatri-public-resource-v1"
MAX_BYTES = 512 * 1024
MAX_TEXT = 24000
REDIRECTS = {301, 302, 303, 307, 308}
FILE_TYPES = frozenset(("text/plain", "text/csv", "text/markdown", "application/json"))
PAGE_TYPES = frozenset(("text/html", "application/xhtml+xml", "text/plain"))
LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\Z")
V4_SPECIAL = tuple(ipaddress.IPv4Network(value) for value in ("192.0.0.0/24", "192.88.99.0/24"))
TRANSLATED = tuple(ipaddress.IPv6Network(value) for value in ("64:ff9b::/96", "64:ff9b:1::/48", "2002::/16", "2001::/32"))


class PublicResourceError(ValueError):
    pass


def public_url(value):
    if (not isinstance(value, str) or not value or len(value) > 2400 or "\\" in value
            or any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in value)):
        raise PublicResourceError("Invalid public URL")
    try:
        parsed = urlsplit(value)
        standard = {"http": 80, "https": 443}.get(parsed.scheme)
        if not standard or not parsed.hostname or parsed.username is not None or parsed.password is not None or parsed.port not in (None, standard):
            raise PublicResourceError("Public read requires HTTP(S) without credentials or a custom port")
        host = parsed.hostname.encode("idna").decode("ascii").lower().removesuffix(".")
    except PublicResourceError:
        raise
    except (UnicodeError, ValueError) as error:
        raise PublicResourceError("Invalid public URL") from error
    labels = host.split(".")
    if (len(host) > 253 or len(labels) < 2 or any(not LABEL.fullmatch(label) for label in labels)
            or not labels[-1][0].isalpha() or labels[-1] in {"local", "localhost", "internal", "onion", "lan", "test", "invalid"}):
        raise PublicResourceError("The address is not a public DNS hostname")
    return urlunsplit((parsed.scheme, host, parsed.path or "/", parsed.query, ""))


def public_address(value):
    try:
        addr = ipaddress.ip_address(value)
    except ValueError:
        return False
    if not addr.is_global or addr.is_multicast or addr.is_reserved:
        return False
    if addr.version == 4:
        return not any(addr in net for net in V4_SPECIAL)
    return (not addr.scope_id and not addr.is_site_local and addr.ipv4_mapped is None
            and not any(addr in net for net in TRANSLATED))


class PublicResolver(AbstractResolver):
    """The returned numeric addresses, not a second DNS lookup, drive the socket."""
    async def resolve(self, host, port=0, family=socket.AF_UNSPEC):
        records = await asyncio.get_running_loop().getaddrinfo(host, port, family=socket.AF_UNSPEC, type=socket.SOCK_STREAM)
        if not 0 < len(records) <= 32 or any(not public_address(row[4][0]) for row in records):
            raise PublicResourceError("DNS did not resolve exclusively to public addresses")
        results = []
        seen = set()
        for af, _, proto, _, location in records:
            addr = location[0]
            if af not in (socket.AF_INET, socket.AF_INET6) or family not in (socket.AF_UNSPEC, af) or addr in seen:
                continue
            seen.add(addr)
            results.append({"hostname": host, "host": addr, "port": port, "family": af, "proto": proto,
                            "flags": socket.AI_NUMERICHOST | socket.AI_NUMERICSERV})
        if not results:
            raise PublicResourceError("No usable public address")
        return results

    async def close(self):
        pass


@dataclass(frozen=True)
class PublicPage:
    url: str
    title: str
    text: str
    truncated: bool


def clean_text(value):
    return "\n".join(line for row in value.splitlines() if (line := " ".join(
        "".join(c for c in row if c == "\t" or ord(c) >= 32 and ord(c) != 127).split())))


class StaticHtml(HTMLParser):
    ignored = frozenset(("head", "script", "style", "template", "noscript", "svg", "math", "iframe", "object", "canvas"))
    blocks = frozenset(("p", "br", "li", "ul", "ol", "div", "article", "section", "main", "pre", "tr", "h1", "h2", "h3", "h4", "h5", "h6"))

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.hidden = []
        self.inside_title = False
        self.parts, self.title = [], []

    def handle_starttag(self, tag, _attrs):
        if tag == "title" and (not self.hidden or self.hidden[-1] == "head"):
            self.inside_title = True
        elif tag in self.ignored:
            self.hidden.append(tag)
        elif not self.hidden and not self.inside_title and tag in self.blocks:
            self.parts.append("\n")

    def handle_startendtag(self, tag, _attrs):
        if not self.hidden and not self.inside_title and tag in self.blocks:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag == "title":
            self.inside_title = False
        elif self.hidden and self.hidden[-1] == tag:
            self.hidden.pop()
        elif not self.hidden and tag in self.blocks:
            self.parts.append("\n")

    def handle_data(self, data):
        if self.inside_title:
            self.title.append(data)
        elif not self.hidden:
            self.parts.append(data)


def decoded(data, charset):
    # Only text encodings; no Python transform codecs or implicit binary loads.
    value = (charset or "utf-8").casefold().replace("_", "-")
    if value not in {"utf-8", "utf8", "ascii", "us-ascii", "iso-8859-1", "windows-1252", "gbk", "gb18030", "gb2312", "big5"}:
        raise PublicResourceError("Unsupported public text encoding")
    if b"\0" in data:
        raise PublicResourceError("Public resource is not plain text")
    try:
        return data.decode("utf-8-sig" if value in ("utf-8", "utf8") else value)
    except UnicodeError as error:
        raise PublicResourceError("Public text could not be decoded") from error


class PublicResources:
    def __init__(self):
        self.active = self.pages = self.files = 0

    def status(self):
        return {"protocol": PROTOCOL, "static": True, "requiresChatPlatform": False,
                "maxBytes": MAX_BYTES, "pagesRead": self.pages, "textFilesRead": self.files}

    async def _fetch(self, url, accepted, limit, *, same_host=False):
        url = public_url(url)
        original_host = urlsplit(url).hostname
        if not 0 < limit <= MAX_BYTES or self.active >= 4:
            raise PublicResourceError("Public read is busy or exceeds its size budget")
        self.active += 1
        try:
            async with asyncio.timeout(8):
                connector = aiohttp.TCPConnector(resolver=PublicResolver(), use_dns_cache=False, force_close=True)
                async with aiohttp.ClientSession(connector=connector, trust_env=False, cookie_jar=aiohttp.DummyCookieJar(),
                                                 auto_decompress=False, headers={"Accept-Encoding": "identity"}) as session:
                    for attempt in range(4):
                        async with session.get(url, allow_redirects=False, headers={"Accept": ", ".join(sorted(accepted))}) as response:
                            if response.status in REDIRECTS:
                                target = response.headers.get("Location")
                                if not target or attempt == 3:
                                    raise PublicResourceError("Too many or invalid public redirects")
                                redirected = public_url(urljoin(url, target))
                                if same_host and urlsplit(redirected).hostname != original_host:
                                    raise PublicResourceError("A constrained read cannot follow a different host")
                                if url.startswith("https:") and not redirected.startswith("https:"):
                                    raise PublicResourceError("TLS downgrade is not allowed")
                                url = redirected
                                continue
                            if (response.status != 200 or response.content_type not in accepted
                                    or response.headers.get("Content-Encoding", "identity").casefold() != "identity"
                                    or response.content_length is not None and response.content_length > limit):
                                raise PublicResourceError("Public response is unavailable or outside its type/size budget")
                            raw = bytearray()
                            async for chunk in response.content.iter_chunked(16384):
                                if len(raw) + len(chunk) > limit:
                                    raise PublicResourceError("Public response exceeds its size budget")
                                raw.extend(chunk)
                            if not raw or response.content_length is not None and len(raw) != response.content_length:
                                raise PublicResourceError("Public response is empty or incomplete")
                            return url, response.content_type, response.charset, bytes(raw)
        except (aiohttp.ClientError, OSError, TimeoutError) as error:
            raise PublicResourceError("Public network read did not complete") from error
        finally:
            self.active -= 1
        raise PublicResourceError("Public network read did not complete")

    async def read_page(self, url, *, same_host=False):
        url, kind, charset, raw = await self._fetch(url, PAGE_TYPES, MAX_BYTES, same_host=same_host)
        source = decoded(raw, charset)
        title = ""
        if kind != "text/plain":
            parser = StaticHtml()
            parser.feed(source)
            parser.close()
            source = "".join(parser.parts)
            title = clean_text("".join(parser.title))[:200]
        text = clean_text(source)
        if not text:
            raise PublicResourceError("No static page text was found")
        self.pages += 1
        return PublicPage(url, title, text[:MAX_TEXT], len(text) > MAX_TEXT)

    async def read_text_file(self, url, limit=MAX_BYTES):
        _, _, charset, data = await self._fetch(url, FILE_TYPES, min(limit, MAX_BYTES))
        decoded(data, charset)
        self.files += 1
        return data
