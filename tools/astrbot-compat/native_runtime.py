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
import re
import secrets

import httpx
from aiohttp import WSMsgType, web
from astrbot.core.provider.entities import ProviderType
from astrbot.core.provider.sources.openai_source import ProviderOpenAIOfficial
from native_onebot import NativeOneBotBinding, PROTOCOL as ONEBOT_PROTOCOL, SCOPED_READ_PROTOCOL
from native_command_reply import PROTOCOL as COMMAND_REPLY_PROTOCOL
from native_command_model import NativeCommandModel
from native_ingress import NativeIngress, PROTOCOL as INGRESS_PROTOCOL, OBSERVER_PROTOCOL
from native_inbound_components import PROTOCOL as INBOUND_COMPONENT_PROTOCOL
from native_lifecycle import ReadyHookDispatch
from native_session_send import ConfiguredSessionDelivery, NOTICE_PROTOCOL, PROTOCOL as CONFIGURED_SESSION_PROTOCOL
from native_wait_hooks import NativeTextWindow
from plain_request_hooks import NativePlainRequestHooks


RUNTIME_PROTOCOL = "napatri-runtime-v1"
PROVIDER_ID = "napatri-chat"
MODEL_PREFIX = "/provider/v1"
MAX_WIRE = 32 * 1024 * 1024
MAX_BUFFER = 16 * 1024 * 1024
MODEL_NAME = re.compile(r"[a-zA-Z0-9_.:/-]{1,90}\Z")
QQ_ID = re.compile(r"[1-9]\d{4,19}\Z")
REQUEST_ID = re.compile(r"[a-f0-9]{32}\Z")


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
    def __init__(self, lifecycle):
        self.lifecycle = lifecycle
        self.socket = None
        self.descriptor = None
        self.provider = None
        self.onebot = NativeOneBotBinding(self)
        self.session_delivery = ConfiguredSessionDelivery(self.onebot)
        self.ready_hooks = ReadyHookDispatch(self.onebot.platform_is_ready)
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
            "connections": self.connections, "provider": {
                "id": PROVIDER_ID, "model": self.provider.get_model(),
                "available": self.connected, "verified": self.provider_checked,
            } if self.provider is not None else None,
            "modelRequests": self.model_requests, "modelCompleted": self.model_completed,
            "modelFailed": self.model_failed,
            "commandModel": self.command_models.status(),
            "oneBot": self.onebot.status(),
            "configuredSessionSend": self.session_delivery.status(),
            "lifecycle": self.ready_hooks.status(),
            "plainRequest": self.plain_request.status(),
            "textWindow": self.text_window.status(),
            "ingress": self.ingress.status(),
        }

    @staticmethod
    def valid_descriptor(hello):
        if not isinstance(hello, dict) or hello.get("kind") != "hello" or hello.get("protocol") != RUNTIME_PROTOCOL:
            return None
        role, account, model = (hello.get(k) for k in ("role", "account", "model"))
        owner = hello.get("owner", "")
        if (not isinstance(role, str) or not role.strip() or len(role) > 160
                or not isinstance(account, str) or not QQ_ID.fullmatch(account)
                or not isinstance(model, str) or not MODEL_NAME.fullmatch(model)
                or not isinstance(owner, str) or (owner and (not QQ_ID.fullmatch(owner) or owner == account))):
            return None
        return {"role": role, "account": account, "owner": owner, "model": model,
                "configuredSessionProtocol": CONFIGURED_SESSION_PROTOCOL if hello.get("configuredSessionProtocol") == CONFIGURED_SESSION_PROTOCOL else None}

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
            provider = ProviderOpenAIOfficial({
                "id": PROVIDER_ID, "type": "openai_chat_completion", "enable": True,
                "key": [self.model_token], "api_base": self.model_base,
                "provider": "napatri", "model": model, "timeout": 180,
            }, manager.provider_settings)
            if PROVIDER_ID in manager.inst_map:
                await provider.terminate()
                raise RuntimeError("NapAtri provider ID already occupied")
            self.provider = provider
            manager.inst_map[PROVIDER_ID] = provider
            manager.provider_insts.append(provider)
        elif self.provider.get_model() != model:
            self.provider.provider_config["model"] = model
            self.provider.set_model(model)
        self.provider_checked = False
        # Use the real manager/instances, not a fake provider list or a persisted
        # second model configuration. Native per-session provider lookup still
        # has its normal fallback to the registered instance.
        manager.curr_provider_inst = self.provider
        manager.default_chat_provider_id = PROVIDER_ID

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
                                    "oneBotProtocol": ONEBOT_PROTOCOL, "ingressProtocol": INGRESS_PROTOCOL,
                                    "scopedReadProtocol": SCOPED_READ_PROTOCOL,
                                    "observerProtocol": OBSERVER_PROTOCOL,
                                    "inboundComponentProtocol": INBOUND_COMPONENT_PROTOCOL,
                                    "commandReplyProtocol": COMMAND_REPLY_PROTOCOL,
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

    async def request_text_once(self, messages):
        """One ordinary JSON completion on the verified existing model link."""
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
            return value if isinstance(value, str) and value.strip() and "\x00" not in value and len(value.encode("utf-8")) <= 16000 else None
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
                web.post("/runtime/onebot-check", self.onebot.check),
                web.post("/runtime/onebot-scope-check", self.onebot.check_scoped_reads), *self.plain_request.routes(), *self.text_window.routes(),
                web.get(MODEL_PREFIX + "/models", self.models), web.post(MODEL_PREFIX + "/chat/completions", self.model_http)]
