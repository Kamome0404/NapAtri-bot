# SPDX-License-Identifier: AGPL-3.0-or-later
"""Native AstrBot provider on NapAtri's existing main-process IPC connection.

The upstream OpenAI provider and SDK still build requests, parse model replies,
handle tool-call *data* and streaming, and own their ordinary retry semantics.
This adapter only replaces the HTTP transport. No upstream credential, new model
server or extra QQ connection is created in the AstrBot component.
"""
from __future__ import annotations

import asyncio
import base64
import hmac
import json
import math
import re
import secrets
import tempfile
from pathlib import Path
from types import SimpleNamespace

import httpx
from aiohttp import WSMsgType, web
from astrbot.core.agent.run_context import ContextWrapper
from astrbot.core.utils.astrbot_path import get_astrbot_root
from astrbot.core.utils.plugin_scope import current_plugin_id
from native_artifacts import ArtifactError, ArtifactWorkspace, PROTOCOL as ARTIFACT_PROTOCOL, artifact_tools
from astrbot.core.provider.entities import ProviderRequest, ProviderType
from astrbot.core.agent.tool import ToolSet
from native_scoped_agent import PROTOCOL as SCOPED_AGENT_PROTOCOL, ScopedAgentError, run_scoped_agent
from astrbot.core.provider.sources.openai_source import ProviderOpenAIOfficial
from native_onebot import LEASE, NativeOneBotBinding, PROTOCOL as ONEBOT_PROTOCOL, SCOPED_READ_PROTOCOL
from native_command_reply import FILE_UPLOAD_PROTOCOL, GROUP_FILES_PROTOCOL, GROUP_FOLDER_CREATE_PROTOCOL, SINGLE_FORWARD_PROTOCOL, PROTOCOL as COMMAND_REPLY_PROTOCOL
from native_group_management import PROTOCOL as GROUP_ACTION_PROTOCOL
from native_command_model import NativeCommandModel
from native_ingress import NativeIngress, PROTOCOL as INGRESS_PROTOCOL, OBSERVER_PROTOCOL
from native_public_resources import PublicResourceError, PublicResources
from native_public_tools import issued_public_page_tools
from native_provider_services import GATEWAY_PROVIDER_ID as PROVIDER_ID, configured_model_status, preserve_default_chat
from native_inbound_components import PROTOCOL as INBOUND_COMPONENT_PROTOCOL
from native_lifecycle import ReadyHookDispatch
from native_conversation_view import PluginConversationView
from native_plugin_clock import OwnedPluginClock
from native_session_send import ConfiguredSessionDelivery, NOTICE_PROTOCOL, PROTOCOL as CONFIGURED_SESSION_PROTOCOL
from native_wait_hooks import NativeTextWindow
from plain_request_hooks import NativePlainRequestHooks


RUNTIME_PROTOCOL = "napatri-runtime-v1"
MODEL_BOOT_PROTOCOL = "napatri-model-first-v1"
MODEL_PREFIX = "/provider/v1"
MAX_WIRE = 32 * 1024 * 1024
MAX_BUFFER = 16 * 1024 * 1024
MODEL_NAME = re.compile(r"[a-zA-Z0-9_.:/-]{1,90}\Z")
QQ_ID = re.compile(r"[1-9]\d{4,19}\Z")
REQUEST_ID = re.compile(r"[a-f0-9]{32}\Z")


# Public plugin chat options that AstrBot 4.30.3 accepts as OpenAI-compatible
# kwargs but drops in ProviderOpenAIOfficial._prepare_chat_payload. They belong
# only to the one bound napAtri-chat provider instance and only to its
# non-streaming text_chat call; nothing here is written to shared attributes.
_RESPONSE_FORMAT_KEYS = {
    "text": frozenset(("type",)),
    "json_object": frozenset(("type",)),
    "json_schema": frozenset(("type", "json_schema")),
}
_JSON_SCHEMA_KEYS = frozenset(("name", "description", "schema", "strict"))
_JSON_SCHEMA_NAME = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
_JSON_MAX_DEPTH = 64
_JSON_MAX_NODES = 4096
_PLUGIN_OPTIONS_KWARG = "_napatri_plugin_chat_options_v1"
_PLUGIN_CHAT_MARK = object()


def _plain_json_snapshot(value, budget, depth=0):
    """Validate a pure JSON value and return an owned snapshot of it.

    The budget is charged on every visit, including shared subtrees, so a
    shared DAG cannot expand without bound. Strings must be strict UTF-8.
    """
    if depth > _JSON_MAX_DEPTH or budget[0] <= 0:
        return False, None
    budget[0] -= 1
    if value is None or type(value) is bool:
        return True, value
    if type(value) is str:
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            return False, None
        return True, value
    if type(value) is int:
        return True, value
    if type(value) is float:
        return (True, value) if math.isfinite(value) else (False, None)
    if type(value) is list:
        result = []
        for item in value:
            ok, snapshot = _plain_json_snapshot(item, budget, depth + 1)
            if not ok:
                return False, None
            result.append(snapshot)
        return True, result
    if type(value) is dict:
        result = {}
        for key, item in value.items():
            if type(key) is not str:
                return False, None
            try:
                key.encode("utf-8")
            except UnicodeEncodeError:
                return False, None
            ok, snapshot = _plain_json_snapshot(item, budget, depth + 1)
            if not ok:
                return False, None
            result[key] = snapshot
        return True, result
    return False, None


def _response_format_snapshot(value):
    """Return an owned copy of a standard response_format, or None to ignore."""
    if type(value) is not dict:
        return None
    kind = value.get("type")
    if type(kind) is not str or kind not in _RESPONSE_FORMAT_KEYS:
        return None
    if set(value) != _RESPONSE_FORMAT_KEYS[kind]:
        return None
    if kind != "json_schema":
        return {"type": kind}
    spec = value.get("json_schema")
    if type(spec) is not dict or not set(spec) <= _JSON_SCHEMA_KEYS:
        return None
    name = spec.get("name")
    if type(name) is not str or _JSON_SCHEMA_NAME.fullmatch(name) is None:
        return None
    description = spec.get("description")
    if description is not None:
        if type(description) is not str:
            return None
        try:
            description.encode("utf-8")
        except UnicodeEncodeError:
            return None
    strict = spec.get("strict")
    if strict is not None and type(strict) is not bool:
        return None
    schema = spec.get("schema")
    if type(schema) is not dict:
        return None
    ok, schema_snapshot = _plain_json_snapshot(schema, [_JSON_MAX_NODES])
    if not ok:
        return None
    try:
        json.dumps(schema_snapshot, allow_nan=False)
    except (TypeError, ValueError, OverflowError, RecursionError):
        return None
    snapshot = {"type": "json_schema", "json_schema": {"name": name, "schema": schema_snapshot}}
    if description is not None:
        snapshot["json_schema"]["description"] = description
    if strict is not None:
        snapshot["json_schema"]["strict"] = strict
    return snapshot


def _in_range(value, low, high):
    if type(value) is int:
        return low <= value <= high
    return type(value) is float and math.isfinite(value) and low <= value <= high


def _plugin_chat_options(kwargs):
    options = {}
    temperature = kwargs.get("temperature")
    if _in_range(temperature, 0, 2):
        options["temperature"] = temperature
    top_p = kwargs.get("top_p")
    if _in_range(top_p, 0, 1):
        options["top_p"] = top_p
    response_format = _response_format_snapshot(kwargs.get("response_format"))
    if response_format is not None:
        options["response_format"] = response_format
    return options or None


class _NativePluginProvider(ProviderOpenAIOfficial):
    """The bound gateway provider, with a local fix for public kwargs dropped by
    AstrBot 4.30.3. Inherits streaming and every other SDK behaviour unchanged."""

    async def text_chat(self, prompt=None, session_id=None, image_urls=None, audio_urls=None,
                        func_tool=None, contexts=None, system_prompt=None, tool_calls_result=None,
                        model=None, extra_user_content_parts=None, tool_choice="auto",
                        request_max_retries=None, **kwargs):
        # Only the non-streaming entry adds this marker; any caller-supplied
        # value under our private keyword is replaced (never trusted).
        kwargs = {**kwargs, _PLUGIN_OPTIONS_KWARG: _PLUGIN_CHAT_MARK}
        return await super().text_chat(prompt, session_id, image_urls, audio_urls, func_tool,
            contexts, system_prompt, tool_calls_result, model, extra_user_content_parts,
            tool_choice, request_max_retries, **kwargs)

    async def _prepare_chat_payload(self, *args, **kwargs):
        marked = kwargs.pop(_PLUGIN_OPTIONS_KWARG, None) is _PLUGIN_CHAT_MARK
        # Validate + snapshot BEFORE awaiting the SDK (which assembles its
        # messages across awaits). Never keep the caller's mutable schema ref.
        options = _plugin_chat_options(kwargs) if marked else None
        payloads, context_query = await super()._prepare_chat_payload(*args, **kwargs)
        if options:
            for key, value in options.items():
                payloads.setdefault(key, value)  # never replace an SDK/host value
        return payloads, context_query


class ModelCall:
    def __init__(self, request_id, socket):
        self.id = request_id
        self.socket = socket
        self.head = asyncio.get_running_loop().create_future()
        self.queue = asyncio.Queue()
        self.buffered = 0
        self.finished = False

    def fail(self, error):
        if self.finished:
            return
        self.finished = True
        if not self.head.done():
            self.head.set_exception(error)
        else:
            self.queue.put_nowait(error)

    def put_data(self, data):
        if self.finished:
            return
        self.buffered += len(data)
        if self.buffered > MAX_BUFFER:
            raise BufferError("NapAtri model reader is not keeping up")
        self.queue.put_nowait(data)

    def finish(self):
        if not self.finished:
            self.finished = True
            if not self.head.done():
                self.head.set_exception(httpx.ReadError("Model response ended before headers"))
            else:
                self.queue.put_nowait(None)


class RuntimeByteStream:
    """Stream the actual upstream body; cancelling a reader cancels its RPC."""
    def __init__(self, runtime, call):
        self.runtime = runtime
        self.call = call

    async def __aiter__(self):
        try:
            while True:
                data = await asyncio.wait_for(self.call.queue.get(), timeout=180)
                if data is None:
                    break
                if isinstance(data, BaseException):
                    raise data
                self.call.buffered -= len(data)
                yield data
        except TimeoutError as exc:
            raise httpx.ReadTimeout("NapAtri model response timed out") from exc
        finally:
            await self.runtime.cancel_model(self.call)


class NativeRuntime:
    def __init__(self, lifecycle, *, declared_services=()):
        self.lifecycle = lifecycle
        self.declared_services = declared_services
        self.socket = None
        self.descriptor = None
        self.provider = None
        self.public_resources = PublicResources()
        self.artifact_checks = 0
        self.scoped_agents = self.scoped_tool_receipts = self.scoped_agent_active = self.scoped_page_receipts = 0
        self.onebot = NativeOneBotBinding(self)
        self.session_delivery = ConfiguredSessionDelivery(self.onebot)
        self.ready_hooks = ReadyHookDispatch(self.onebot.platform_is_ready)
        self.plugin_clock = OwnedPluginClock(lifecycle.cron_manager, lifecycle.star_context.get_all_stars)
        self.plugin_tasks = getattr(lifecycle, "owned_plugin_tasks", None)
        manager = getattr(lifecycle, "conversation_manager", None)
        self.conversation_view = PluginConversationView(manager) if manager is not None else None
        self.plain_request = NativePlainRequestHooks(self)
        self.command_models = NativeCommandModel(self)
        self.ingress = NativeIngress(self)
        self.text_window = NativeTextWindow(self)
        # Distinct, model-only loopback credential. Native plugins using the
        # provider's standard base URL/key also work; it cannot authenticate
        # any of the component's management or view endpoints.
        self.model_token = secrets.token_hex(32)
        self.model_base = None
        self.pending = {}
        self.bind_lock = asyncio.Lock()
        self.closing = False
        self.model_requests = 0
        self.model_completed = 0
        self.model_failed = 0
        self.provider_checked = False
        self.connections = 0

    @property
    def connected(self):
        return self.socket is not None and not self.socket.closed and not self.closing

    def status(self):
        return {
            "protocol": RUNTIME_PROTOCOL, "connected": self.connected,
            "modelBootProtocol": MODEL_BOOT_PROTOCOL,
            "modelWithoutPlatform": self.connected and not self.onebot.verified,
            "connections": self.connections, "provider": {
                "id": PROVIDER_ID, "model": self.provider.get_model(),
                "available": self.connected, "verified": self.provider_checked,
            } if self.provider is not None else None,
            "modelRequests": self.model_requests, "modelCompleted": self.model_completed,
            "configuredModels": configured_model_status(self.declared_services, self.lifecycle.provider_manager),
            "modelFailed": self.model_failed,
            "commandModel": self.command_models.status(),
            "scopedAgent": {"protocol": SCOPED_AGENT_PROTOCOL, "modelBound": self.connected and self.provider is not None,
                            "runs": self.scoped_agents, "verifiedToolOperations": self.scoped_tool_receipts,
                            "verifiedPublicReads": self.scoped_page_receipts, "directSend": False},
            "publicResource": self.public_resources.status(),
            "scopedArtifacts": {"protocol": ARTIFACT_PROTOCOL, "requiresChatPlatform": False,
                                "ownerScopeRequired": True, "checks": self.artifact_checks},
            "oneBot": self.onebot.status(),
            "configuredSessionSend": self.session_delivery.status(),
            "lifecycle": self.ready_hooks.status(),
            "pluginClock": self.plugin_clock.status(),
            "pluginTasks": self.plugin_tasks.status() if self.plugin_tasks is not None else None,
            "conversationView": self.conversation_view.status() if self.conversation_view is not None else None,
            "plainRequest": self.plain_request.status(),
            "textWindow": self.text_window.status(),
            "ingress": self.ingress.status(),
        }

    @staticmethod
    def valid_platform_identity(account, owner):
        return (isinstance(account, str) and QQ_ID.fullmatch(account) is not None
                and isinstance(owner, str) and (not owner or (owner != account and QQ_ID.fullmatch(owner) is not None)))

    @staticmethod
    def valid_descriptor(hello):
        if not isinstance(hello, dict) or hello.get("kind") != "hello" or hello.get("protocol") != RUNTIME_PROTOCOL:
            return None
        role, account, model = (hello.get(k) for k in ("role", "account", "model"))
        owner = hello.get("owner", "")
        boot = MODEL_BOOT_PROTOCOL if hello.get("modelBootProtocol") == MODEL_BOOT_PROTOCOL else None
        no_platform = boot is not None and account == owner == ""
        if (not isinstance(role, str) or not role.strip() or len(role) > 160
                or not isinstance(model, str) or not MODEL_NAME.fullmatch(model)
                or not (no_platform or NativeRuntime.valid_platform_identity(account, owner))):
            return None
        return {"role": role, "account": account, "owner": owner, "model": model, "modelBootProtocol": boot,
                "commandFileProtocol": FILE_UPLOAD_PROTOCOL if hello.get("commandFileProtocol") == FILE_UPLOAD_PROTOCOL else None,
                 "groupFilesProtocol": GROUP_FILES_PROTOCOL if (hello.get("groupFilesProtocol") == GROUP_FILES_PROTOCOL
                     and hello.get("commandFileProtocol") == FILE_UPLOAD_PROTOCOL) else None,
                 "groupFolderCreateProtocol": GROUP_FOLDER_CREATE_PROTOCOL if (hello.get("groupFolderCreateProtocol") == GROUP_FOLDER_CREATE_PROTOCOL
                     and hello.get("groupFilesProtocol") == GROUP_FILES_PROTOCOL and hello.get("commandFileProtocol") == FILE_UPLOAD_PROTOCOL) else None,
                "singleForwardProtocol": SINGLE_FORWARD_PROTOCOL if hello.get("singleForwardProtocol") == SINGLE_FORWARD_PROTOCOL else None,
                 "commandManagementProtocol": GROUP_ACTION_PROTOCOL if hello.get("commandManagementProtocol") == GROUP_ACTION_PROTOCOL else None,
                "configuredSessionProtocol": CONFIGURED_SESSION_PROTOCOL if hello.get("configuredSessionProtocol") == CONFIGURED_SESSION_PROTOCOL else None}

    def accept_platform_state(self, frame):
        """A model peer can name its verified transport later; never grant it here."""
        desc = self.descriptor
        if desc is None or "lease" not in frame:
            return False
        lease = frame["lease"]
        if lease is None:
            return "identity" not in frame  # Detach never writes identity.
        if not isinstance(lease, str) or LEASE.fullmatch(lease) is None:
            return False
        if not desc.get("modelBootProtocol"):
            return "identity" not in frame and self.valid_platform_identity(desc["account"], desc["owner"])
        identity = frame.get("identity")
        if not isinstance(identity, dict) or set(identity) != {"account", "owner"}:
            return False
        account, owner = identity["account"], identity["owner"]
        if not self.valid_platform_identity(account, owner):
            return False
        if desc["account"]:
            return (account, owner) == (desc["account"], desc["owner"])
        # This comes only through the authenticated NapAtri runtime socket.
        # NativeOneBotBinding must still prove get_login_info for this lease.
        desc["account"], desc["owner"] = account, owner
        return True

    def bind_address(self, port):
        self.model_base = f"http://127.0.0.1:{port}{MODEL_PREFIX}"

    def accepts_model_token(self, req):
        # This token is only valid for the two standard model resources, not
        # for runtime, plugin management or any other HTTP route.
        valid_route = (req.method == "GET" and req.path == MODEL_PREFIX + "/models") or (req.method == "POST" and req.path == MODEL_PREFIX + "/chat/completions")
        return valid_route and hmac.compare_digest(req.headers.get("Authorization", ""), "Bearer " + self.model_token)

    async def bind_provider(self, model):
        manager = self.lifecycle.provider_manager
        if self.provider is None:
            if not self.model_base:
                raise RuntimeError("Native model endpoint is not listening")
            provider = _NativePluginProvider({
                "id": PROVIDER_ID, "type": "openai_chat_completion", "enable": True,
                "key": [self.model_token], "api_base": self.model_base,
                "provider": "napatri", "model": model, "timeout": 180,
            }, manager.provider_settings)
            if PROVIDER_ID in manager.inst_map:
                await provider.terminate()
                raise RuntimeError("NapAtri provider ID already occupied")
            self.provider = provider
            manager.inst_map[PROVIDER_ID] = provider
        elif self.provider.get_model() != model:
            self.provider.provider_config["model"] = model
            self.provider.set_model(model)
        self.provider_checked = False
        # Retain the original default chat fallback while exposing original
        # SDK instances by their own explicit choices and types.
        preserve_default_chat(manager, self.provider)

    async def handle(self, req):
        ws = web.WebSocketResponse(heartbeat=20, max_msg_size=MAX_WIRE, compress=False)
        await ws.prepare(req)
        try:
            message = await ws.receive(timeout=8)
            try:
                hello = json.loads(message.data) if message.type == WSMsgType.TEXT else None
            except (TypeError, ValueError):
                hello = None
            descriptor = self.valid_descriptor(hello)
            if descriptor is None or self.closing:
                await ws.close(code=1008, message=b"invalid runtime descriptor")
                return ws
            async with self.bind_lock:
                if self.connected:
                    await ws.close(code=1008, message=b"runtime already bound")
                    return ws
                self.socket = ws
                self.descriptor = descriptor
                try:
                    await self.bind_provider(descriptor["model"])
                except Exception as error:
                    print("NapAtri provider bind:", type(error).__name__, flush=True)
                    await ws.close(code=1011, message=b"provider binding failed")
                    return ws
                self.connections += 1
                await ws.send_json({"kind": "ready", "protocol": RUNTIME_PROTOCOL, "provider": PROVIDER_ID,
                                     "modelBootProtocol": descriptor["modelBootProtocol"],
                                    "oneBotProtocol": ONEBOT_PROTOCOL, "ingressProtocol": INGRESS_PROTOCOL,
                                    "scopedReadProtocol": SCOPED_READ_PROTOCOL,
                                    "observerProtocol": OBSERVER_PROTOCOL,
                                    "inboundComponentProtocol": INBOUND_COMPONENT_PROTOCOL,
                                    "commandReplyProtocol": COMMAND_REPLY_PROTOCOL,
                                    "commandFileProtocol": descriptor["commandFileProtocol"],
                                     "groupFilesProtocol": descriptor["groupFilesProtocol"],
                                     "groupFolderCreateProtocol": descriptor["groupFolderCreateProtocol"],
                                    "commandManagementProtocol": descriptor["commandManagementProtocol"],
                                     "singleForwardProtocol": descriptor["singleForwardProtocol"],
                                    "noticeSessionProtocol": NOTICE_PROTOCOL if descriptor["configuredSessionProtocol"] else None,
                                    "configuredSessionProtocol": descriptor["configuredSessionProtocol"]})
                self.lifecycle.provider_manager._notify_provider_changed(PROVIDER_ID, ProviderType.CHAT_COMPLETION, None)
                print("NapAtri native provider bound.", flush=True)
            async for message in ws:
                if message.type != WSMsgType.TEXT:
                    continue
                try:
                    frame = json.loads(message.data)
                    if isinstance(frame, dict) and frame.get("kind") == "onebot_ingress":
                        await self.ingress.receive(ws, frame)
                    elif isinstance(frame, dict) and frame.get("kind") == "onebot_retention_result":
                        self.ingress.retention_result(ws, frame)
                    elif isinstance(frame, dict) and str(frame.get("kind", "")).startswith("onebot_"):
                        if frame["kind"] == "onebot_state" and not self.accept_platform_state(frame):
                            continue
                        await self.onebot.receive(ws, frame)
                    else:
                        await self.receive_model(ws, frame)
                except (TypeError, ValueError):
                    continue
        except (ConnectionError, TimeoutError):
            pass
        finally:
            if self.socket is ws:
                self.socket = None
                self.provider_checked = False
                self.fail_socket(ws)
                self.plain_request.discard_socket(ws)
                self.ingress.discard_socket(ws)
                await self.onebot.detach(ws)
                print("NapAtri native runtime disconnected.", flush=True)
            await ws.close()
        return ws

    def fail_socket(self, ws):
        for call in list(self.pending.values()):
            if call.socket is ws:
                self.pending.pop(call.id, None)
                call.fail(httpx.ReadError("NapAtri model service disconnected"))
                self.model_failed += 1

    async def open_model(self, body):
        socket = self.socket
        if not self.connected or socket is None:
            raise httpx.ConnectError("NapAtri main model service is offline")
        if not isinstance(body, dict) or not isinstance(body.get("messages"), list):
            raise httpx.RequestError("Invalid chat completion request")
        if body.get("model") != self.descriptor["model"]:
            raise httpx.RequestError("The requested model is not configured in NapAtri")
        request_id = secrets.token_hex(16)
        call = ModelCall(request_id, socket)
        self.pending[request_id] = call
        self.model_requests += 1
        try:
            await socket.send_json({"kind": "model_request", "id": request_id, "body": body})
            head = await asyncio.wait_for(call.head, timeout=180)
            return call, head
        except BaseException:
            await self.cancel_model(call)
            raise

    async def request_text_once(self, messages, *, on_usage=None):
        """One verified JSON completion; optionally report its usage without changing the text contract."""
        if not self.connected or not self.descriptor or not messages or len(messages) > 36:
            return None
        body = {"model": self.descriptor["model"], "messages": messages, "stream": False, "max_tokens": 900}
        if len(json.dumps(body, ensure_ascii=False).encode("utf-8")) > 40000:
            return None
        call, head = await self.open_model(body)
        try:
            if head["status"] != 200 or head["headers"].get("content-type", "").split(";", 1)[0].lower() != "application/json":
                return None
            raw = bytearray()
            async for chunk in RuntimeByteStream(self, call):
                raw.extend(chunk)
                if len(raw) > 512000:
                    return None
            data = json.loads(raw)
            choices = data.get("choices") if isinstance(data, dict) else None
            choice = choices[0] if isinstance(choices, list) and len(choices) == 1 else None
            message = choice.get("message") if isinstance(choice, dict) and choice.get("finish_reason") == "stop" else None
            if (not isinstance(message, dict) or message.get("role") != "assistant" or message.get("tool_calls")
                    or message.get("function_call") or message.get("refusal")):
                return None
            value = message.get("content")
            if not isinstance(value, str) or not value.strip() or "\x00" in value or len(value.encode("utf-8")) > 16000:
                return None
            if on_usage is not None:
                try:
                    from native_model_response import final_response_usage

                    on_usage(final_response_usage(data.get("usage")))
                except Exception:
                    pass  # Optional metadata cannot invalidate the accepted text.
            return value
        except (UnicodeError, ValueError, httpx.RequestError):
            return None
        finally:
            await self.cancel_model(call)

    async def cancel_model(self, call):
        if self.pending.get(call.id) is not call:
            return
        self.pending.pop(call.id, None)
        if not call.head.done():
            call.head.cancel()
        if call.socket is self.socket and self.connected:
            try:
                await call.socket.send_json({"kind": "model_cancel", "id": call.id})
            except ConnectionError:
                pass
        if not call.finished:
            call.finished = True
            self.model_failed += 1

    async def receive_model(self, ws, frame):
        if not isinstance(frame, dict) or ws is not self.socket:
            return
        request_id = frame.get("id")
        if not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id):
            return
        call = self.pending.get(request_id)
        if call is None or call.socket is not ws or call.finished:
            return
        kind = frame.get("kind")
        try:
            if kind == "model_start":
                status, headers = frame.get("status"), frame.get("headers")
                if call.head.done() or type(status) is not int or not 100 <= status <= 599 or not isinstance(headers, dict):
                    raise ValueError("bad response headers")
                filtered = {k: v for k, v in headers.items() if k in ("content-type", "x-request-id", "request-id", "retry-after") and isinstance(v, str)}
                call.head.set_result({"status": status, "headers": filtered})
            elif kind == "model_chunk":
                if not call.head.done():
                    raise ValueError("data before headers")
                raw = frame.get("data")
                if not isinstance(raw, str) or len(raw) > MAX_WIRE:
                    raise ValueError("bad model chunk")
                call.put_data(base64.b64decode(raw, validate=True))
            elif kind == "model_end":
                self.pending.pop(request_id, None)
                call.finish()
                if call.head.done() and not call.head.cancelled() and call.head.exception() is None and 200 <= call.head.result()["status"] < 300:
                    self.model_completed += 1
                else:
                    self.model_failed += 1
            elif kind == "model_error":
                self.pending.pop(request_id, None)
                call.fail(httpx.ReadError("NapAtri model request failed or was cancelled"))
                self.model_failed += 1
        except (ValueError, BufferError):
            call.fail(httpx.ReadError("Invalid or excessive NapAtri model response"))
            self.model_failed += 1
            await self.cancel_model(call)

    @staticmethod
    def model_error(message, status):
        return web.json_response({"error": {"message": message, "type": "napatri_bridge_error"}}, status=status)

    async def models(self, _req):
        if not self.connected or not self.descriptor:
            return self.model_error("NapAtri main model service is offline", 503)
        return web.json_response({"object": "list", "data": [{
            "id": self.descriptor["model"], "object": "model", "created": 0,
            "owned_by": "napatri",
        }]})

    async def model_http(self, req):
        if not self.connected or not self.descriptor:
            return self.model_error("NapAtri main model service is offline", 503)
        if req.content_length is not None and req.content_length > MAX_WIRE:
            return self.model_error("Model request exceeds the local bridge limit", 413)
        raw = bytearray()
        async for chunk in req.content.iter_chunked(65536):
            raw.extend(chunk)
            if len(raw) > MAX_WIRE:
                return self.model_error("Model request exceeds the local bridge limit", 413)
        try:
            body = json.loads(raw)
        except (UnicodeDecodeError, ValueError):
            return self.model_error("Invalid model request", 400)
        if not isinstance(body, dict) or not isinstance(body.get("messages"), list):
            return self.model_error("Invalid chat completion request", 400)
        if body.get("model") != self.descriptor["model"]:
            return self.model_error("The requested model is not configured in NapAtri", 400)
        try:
            call, head = await self.open_model(body)
        except (httpx.RequestError, ConnectionError, TimeoutError):
            return self.model_error("NapAtri model request did not complete", 502)
        response = web.StreamResponse(status=head["status"], headers=head["headers"])
        try:
            await response.prepare(req)
            async for data in RuntimeByteStream(self, call):
                await response.write(data)
            await response.write_eof()
            return response
        except (httpx.RequestError, ConnectionError, asyncio.CancelledError):
            # Do not synthesize a successful JSON completion or [DONE] marker
            # when a real upstream stream was interrupted.
            response.force_close()
            raise
        finally:
            await self.cancel_model(call)

    async def execute_scoped_agent(self, *, request, tools, context, current, callback=None):
        socket, provider = self.socket, self.provider
        original_model = provider.get_model() if provider is not None else None

        def available():
            return (self.connected and self.socket is socket and self.provider is provider and provider is not None
                    and provider.get_model() == original_model and request.model in (None, original_model) and current() is True)

        if not available() or self.scoped_agent_active >= 3:
            raise ScopedAgentError("The configured Agent model is not available for this original scope")
        self.scoped_agent_active += 1
        try:
            actual = await run_scoped_agent(provider=provider, original=request, tools=tools, context=context,
                                            current=available, callback=callback)
            self.scoped_agents += 1
            self.scoped_tool_receipts += actual.tool_completed
            self.scoped_page_receipts += actual.public_reads
            return actual
        finally:
            self.scoped_agent_active -= 1

    async def artifact_agent_check(self, req):
        # Fixed actual model/tool exercise on an internal temporary text file.
        # No client-selectable prompt, tool, path, account or QQ event.
        if req.query_string or req.can_read_body:
            return web.json_response({"ok": False, "state": "no_input"}, status=400)
        if not self.connected or self.provider is None:
            return web.json_response({"ok": False, "state": "model_offline"}, status=409)
        temp = Path(get_astrbot_root()).resolve(strict=True) / "temp"
        if not temp.is_dir() or temp.is_symlink() or temp.is_junction() or temp.resolve(strict=True) != temp:
            return web.json_response({"ok": False, "state": "unsafe_temp"}, status=409)
        code = "lab-" + secrets.token_hex(9)
        name = "read-proof.txt"
        try:
            async with asyncio.timeout(30):
                with tempfile.TemporaryDirectory(prefix="agent-check-", dir=temp) as scratch:
                    run = ContextWrapper(context=SimpleNamespace(send_to_user=False), tool_call_timeout=3)
                    workspace = ArtifactWorkspace(scratch, owner_name="internal-agent-check", owner_id="internal-agent-check",
                                                  scope_key="fixed diagnostic", current=lambda: not self.closing)
                    await asyncio.to_thread(workspace.save, name, code + "\n")
                    read = artifact_tools(workspace, run).get_tool("astrbot_file_read_tool")
                    request = ProviderRequest(prompt="Call astrbot_file_read_tool with path read-proof.txt. Then answer with only the one single code in the file. Do not guess it.")
                    result = await self.execute_scoped_agent(request=request, tools=ToolSet([read]), context=run, current=lambda: not self.closing)
                text = result.response.completion_text
                matched = isinstance(text, str) and code in text
                passed = matched and result.tool_completed == 1 and result.model_calls == 2 and result.hooks == (1, 1, 1, 1)
                return web.json_response({"ok": passed, "answerMatchedFile": matched, "modelCalls": result.model_calls,
                                          "toolCalls": result.tool_calls, "verifiedToolReads": result.tool_completed,
                                          "beginToolStartEndDone": result.hooks, "requiresChatPlatform": False}, status=200 if passed else 502)
        except (ScopedAgentError, ArtifactError, OSError, TimeoutError) as error:
            return web.json_response({"ok": False, "state": "agent_not_confirmed", "errorType": type(error).__name__}, status=502)

    async def public_agent_check(self, req):
        # Fixed original-model verification, not a prompt or network proxy.
        if req.query_string or req.can_read_body:
            return web.json_response({"ok": False, "state": "no_input"}, status=400)
        if not self.connected or self.provider is None:
            return web.json_response({"ok": False, "state": "model_offline"}, status=409)
        url = "https://www.iana.org/help/example-domains"
        name = "deepseek_fetch_web_page"
        context = ContextWrapper(context=SimpleNamespace(send_to_user=False), tool_call_timeout=8)
        current = lambda: not self.closing
        try:
            # The diagnostic explicitly requests this local fallback; no user
            # configured service is discovered, replaced or contacted here.
            tools = issued_public_page_tools(self.public_resources, context, [name], [url], {}, current)
            request = ProviderRequest(prompt=f"Call {name} with the exact URL {url} first. Using the observed result, answer only with that page's title.")
            async with asyncio.timeout(35):
                actual = await self.execute_scoped_agent(request=request, tools=tools, context=context, current=current)
            value = actual.response.completion_text
            matched = isinstance(value, str) and "example domains" in value.casefold()
            passed = (actual.model_calls == 2 and actual.tool_calls == 1 and actual.public_reads == 1
                      and actual.hooks == (1, 1, 1, 1) and matched)
            return web.json_response({"ok": passed, "answerMatchedPage": matched, "modelCalls": actual.model_calls,
                                      "toolCalls": actual.tool_calls, "verifiedPublicReads": actual.public_reads,
                                      "beginToolStartEndDone": actual.hooks, "backend": "napatri_static_public_read"},
                                     status=200 if passed else 502)
        except (ScopedAgentError, PublicResourceError, TimeoutError) as error:
            return web.json_response({"ok": False, "state": "public_agent_unconfirmed", "errorType": type(error).__name__}, status=502)

    def original_resource_grant(self, run_context, owner, authorized):
        context = self.lifecycle.star_context
        instance = owner.star_cls
        caller = owner.plugin_id

        def current():
            return (not self.closing and getattr(run_context.context, "context", None) is context and callable(authorized)
                    and instance is not None and owner.star_cls is instance and owner.activated and not owner.reserved
                    and bool(caller) and current_plugin_id.get() == caller
                    and any(plugin is owner for plugin in context.get_all_stars()) and authorized() is True)

        if not current():
            raise ArtifactError("Standard resource tools require an active registered plugin and original authorization")
        return current

    def bind_artifact_tools(self, run_context, *, owner, scope_key, authorized):
        """Issue local file tools to an already-approved runner of this host."""
        current = NativeRuntime.original_resource_grant(self, run_context, owner, authorized)
        workspace = ArtifactWorkspace(get_astrbot_root(), owner_name=owner.name, owner_id=owner.plugin_id, scope_key=scope_key, current=current)
        return workspace, artifact_tools(workspace, run_context)

    def bind_public_page_tools(self, run_context, *, owner, authorized, names, links, config):
        current = NativeRuntime.original_resource_grant(self, run_context, owner, authorized)
        return issued_public_page_tools(self.public_resources, run_context, names, links, config, current)

    async def artifact_check(self, req):
        # A fixed in-host diagnostic, no user-supplied path, text or QQ event.
        if req.query_string or req.can_read_body:
            return web.json_response({"ok": False, "state": "no_input"}, status=400)
        if self.closing:
            return web.json_response({"ok": False, "state": "closing"}, status=409)
        temp = Path(get_astrbot_root()).resolve(strict=True) / "temp"
        if not temp.is_dir() or temp.is_symlink() or temp.is_junction() or temp.resolve(strict=True) != temp:
            return web.json_response({"ok": False, "state": "unsafe_temp"}, status=409)
        text = "NapAtri scoped text artifact\nSDK file tools\n"
        name = "sample.txt"
        result = {}
        try:
            with tempfile.TemporaryDirectory(prefix="artifact-check-", dir=temp) as scratch:
                run = ContextWrapper(context=None)
                params = {"owner_name":"internal-artifact-check", "owner_id":"internal-artifact-check", "current":lambda: not self.closing}
                source = ArtifactWorkspace(scratch, scope_key="same fixture", **params)
                workspace = ArtifactWorkspace(scratch, scope_key="same fixture", **params)
                other = ArtifactWorkspace(scratch, scope_key="different fixture", **params)
                tools = artifact_tools(source, run)
                read = artifact_tools(workspace, run).get_tool("astrbot_file_read_tool")
                write = tools.get_tool("astrbot_file_write_tool")
                receipt = json.loads(await write.call(run, path=name, content=text))
                result["wrote"] = receipt.get("state") == "saved" and receipt.get("bytes") == len(text.encode())
                result["doesNotOverwrite"] = json.loads(await write.call(run, path=name, content="different")).get("state") == "denied"
                restored = json.loads(await read.call(run, path=name))
                result["readSameBytes"] = restored.get("text") == text
                blob = workspace.attachment_file(name)
                result["sdkFile"] = blob.name == name and blob.file_ == "base64://" + base64.b64encode(text.encode()).decode("ascii")
                result["isolatedScope"] = json.loads(await artifact_tools(other, run).get_tool("astrbot_file_read_tool").call(run, path=name)).get("state") == "denied"
                result["pathDenied"] = json.loads(await write.call(run, path="../outside.txt", content=text)).get("state") == "denied"
            result["removedOnlyInternalFixture"] = not Path(scratch).exists()
        except (ArtifactError, OSError, ValueError) as error:
            return web.json_response({"ok": False, "state": "artifact_check_failed", "errorType": type(error).__name__}, status=502)
        verified = all(result.values())
        self.artifact_checks += int(verified)
        return web.json_response({"ok": verified, **result}, status=200 if verified else 502)

    async def public_page_check(self, req):
        # Authenticated fixed diagnostic; never a client-configurable URL or a
        # sidecar endpoint for fetching arbitrary input into the control plane.
        if req.query_string or req.can_read_body:
            return web.json_response({"ok": False, "state": "no_input"}, status=400)
        if self.closing:
            return web.json_response({"ok": False, "state": "closing"}, status=409)
        try:
            page = await self.public_resources.read_page("https://www.iana.org/help/example-domains")
            text_file = await self.public_resources.read_text_file("https://www.rfc-editor.org/rfc/rfc2606.txt")
        except PublicResourceError:
            return web.json_response({"ok": False, "state": "public_resource_unavailable"}, status=502)
        return web.json_response({"ok": True, "titleMatched": page.title == "Example Domains",
                                  "textChars": len(page.text), "truncated": page.truncated,
                                  "textFileBytes": len(text_file), "textFileMatched": b"2606" in text_file[:1500],
                                  "requiresChatPlatform": False})

    async def provider_check(self, _req):
        # Fixed, benign provider health check. No supplied prompt, tool call,
        # conversation, QQ message or history is used by this endpoint.
        if self.provider is None or not self.connected:
            return web.json_response({"ok": False, "state": "offline"}, status=409)
        try:
            result = await asyncio.wait_for(self.provider.text_chat(
                prompt="Reply with exactly PONG.", request_max_retries=1,
            ), timeout=55)
            # Count a genuine provider response, not a synthesized success string.
            text = str(getattr(result, "completion_text", "") or "").strip()
            self.provider_checked = bool(text)
            return web.json_response({"ok": self.provider_checked, "provider": PROVIDER_ID,
                                      "model": self.provider.get_model(), "hasOutput": bool(text)})
        except Exception as error:
            self.provider_checked = False
            return web.json_response({"ok": False, "state": "provider_error", "errorType": type(error).__name__}, status=502)

    async def close(self):
        self.closing = True
        self.plugin_clock.suspend()
        if self.plugin_tasks is not None:
            await self.plugin_tasks.close()
        socket, self.socket = self.socket, None
        if socket is not None:
            self.fail_socket(socket)
            self.plain_request.discard_socket(socket)
            self.ingress.discard_socket(socket)
            await self.onebot.detach(socket)
            await socket.close(code=1001, message=b"host stopping")
        await self.ready_hooks.close()
        self.ingress.media_files.close()

    def routes(self):
        return [web.get("/runtime", self.handle), web.post("/runtime/provider-check", self.provider_check),
                 web.post("/runtime/public-page-check", self.public_page_check), web.post("/runtime/artifact-check", self.artifact_check),
                 web.post("/runtime/artifact-agent-check", self.artifact_agent_check),
                 web.post("/runtime/public-agent-check", self.public_agent_check),
                web.post("/runtime/onebot-check", self.onebot.check),
                web.post("/runtime/onebot-scope-check", self.onebot.check_scoped_reads), *self.plain_request.routes(), *self.text_window.routes(),
                web.get(MODEL_PREFIX + "/models", self.models), web.post(MODEL_PREFIX + "/chat/completions", self.model_http)]
