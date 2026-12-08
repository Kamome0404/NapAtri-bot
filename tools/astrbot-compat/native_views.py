# SPDX-License-Identifier: AGPL-3.0-or-later
"""NapAtri transport for AstrBot's original Plugin View service (4.30.3).

The official loader, page discovery, SDK and registered view handlers remain the
source of truth. Only this adapter's local HTTP transport is new. Page tokens
are separate from the component's IPC bearer and name one plugin and one view.
"""
from __future__ import annotations

import asyncio
import secrets
from urllib.parse import quote

import jwt
from aiohttp import web
from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, Response

from astrbot.api.web import PluginRequest, bind_request_context
from astrbot.core.utils.plugin_scope import plugin_id_for_callback, plugin_scope
from astrbot.dashboard.api.plugins import _match_registered_web_api
from astrbot.dashboard.asgi_runtime import (
    DashboardRequestState, FastAPIAppAdapter, call_request_view,
)
from astrbot.dashboard.services.plugin_page_service import (
    PLUGIN_PAGE_ASSET_TOKEN_TYPE, PluginPageService, PluginPageServiceError,
)


LOCAL_OPERATOR = "napatri-local"
# Match the pinned AstrBot Dashboard's default extension-route body limit.
MAX_PAGE_BODY = 128 * 1024 * 1024
PAGE_ASSET_BASE = "/api/v1/plugins/{plugin}/views/{view}/_t/{token}"
PAGE_API_BASE = "/view-api/{token}/{endpoint:.*}"


class NativePluginViews:
    def __init__(self, lifecycle):
        self.lifecycle = lifecycle
        self.manager = lifecycle.plugin_manager
        self.service = PluginPageService(self.manager, lifecycle)
        self.jwt_secret = secrets.token_hex(32)
        # Use AstrBot's own request/Quart compatibility adapter in the existing
        # process. This is not a second Dashboard or listening server.
        self.request_app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
        self.request_app.state.core_lifecycle = lifecycle
        self.adapter = FastAPIAppAdapter(self.request_app)
        self.adapter.config["MAX_CONTENT_LENGTH"] = MAX_PAGE_BODY

    def plugin_by_id(self, plugin_id):
        return next((p for p in self.manager.context.get_all_stars()
                     if p.plugin_id == plugin_id and not p.reserved and p.root_dir_name), None)

    def plugin_by_name(self, name):
        return next((p for p in self.manager.context.get_all_stars()
                     if p.name == name and not p.reserved and p.root_dir_name), None)

    async def describe(self, plugin):
        try:
            return await self.service.serialize_plugin_pages(plugin)
        except (OSError, ValueError) as error:
            print("Plugin view discovery:", plugin.plugin_id, type(error).__name__, flush=True)
            return []

    def standalone_views(self, plugin):
        """Advertise native independently listening consoles, without proxying them.

        AstrBot's View API has no standalone-UVicorn discovery interface. A
        plugin exposing a conventional live server object can keep its original
        HTTP/WebSocket origin, authentication and actual fallback port.
        """
        if not plugin.activated or plugin.star_cls is None:
            return []
        from uvicorn import Server

        results = []
        for attribute in ("web_admin_server", "webui_server", "web_server"):
            wrapper = vars(plugin.star_cls).get(attribute)
            if wrapper is None:
                continue
            server = wrapper if isinstance(wrapper, Server) else vars(wrapper).get("server") if hasattr(wrapper, "__dict__") else None
            if not isinstance(server, Server):
                continue
            cfg = server.config
            if not server.started or type(cfg.port) is not int or not 1 <= cfg.port <= 65535:
                continue
            host = cfg.host
            if host in ("127.0.0.1", "localhost", "0.0.0.0", ""):
                origin = "http://127.0.0.1:"
            elif host in ("::1", "::"):
                origin = "http://[::1]:"
            else:
                continue
            results.append({"name": attribute, "title": "原版独立控制台", "url": origin + str(cfg.port) + "/"})
        return results

    @staticmethod
    def theme(req):
        value = req.query.get("theme", "light")
        return value if value in ("light", "dark") else "light"

    def claims(self, token):
        try:
            claims = jwt.decode(token, self.jwt_secret, algorithms=["HS256"])
        except (jwt.InvalidTokenError, TypeError, ValueError):
            raise web.HTTPUnauthorized(text="Plugin view expired. Reopen it from NapAtri.") from None
        if (claims.get("token_type") != PLUGIN_PAGE_ASSET_TOKEN_TYPE
                or claims.get("purpose") != "page_session"
                or claims.get("username") != LOCAL_OPERATOR):
            raise web.HTTPUnauthorized(text="Invalid plugin view session.")
        plugin = self.plugin_by_name(claims.get("plugin_name"))
        if not plugin or not plugin.activated:
            raise web.HTTPForbidden(text="Plugin view is not active.")
        return claims, plugin

    async def entry(self, req):
        plugin = self.plugin_by_id(req.query.get("id"))
        if not plugin or not plugin.activated:
            return web.json_response({"ok": False, "msg": "插件未启用或已卸载。"}, status=404)
        theme = self.theme(req)
        view = req.query.get("view", "")
        try:
            page = await self.service.get_plugin_page_entry_config(
                plugin_name=plugin.name, view_name=view, jwt_secret=self.jwt_secret,
                username=LOCAL_OPERATOR, locale="zh-CN",
            )
            token = self.service.issue_plugin_page_asset_token(
                plugin_name=plugin.name, view_name=page["name"], jwt_secret=self.jwt_secret,
                username=LOCAL_OPERATOR, locale="zh-CN",
            )
            # The SDK and relative asset URLs use the official token-path shape.
            page["content_path"] = self.service.build_plugin_page_view_content_path(
                plugin.name, page["name"], token,
            ) + "?asset_token=" + quote(token, safe="") + "&theme=" + theme
            context = self.service.build_initial_context(
                asset_token=token, jwt_secret=self.jwt_secret, locale="zh-CN", theme=theme,
            )
            return web.json_response({"ok": True, "page": page, "context": context, "session": token})
        except PluginPageServiceError as error:
            return web.json_response({"ok": False, "msg": error.public_message}, status=error.status_code)

    def asset_response(self, payload):
        headers = self.service.build_security_headers()
        # The original SDK executes in an opaque-origin iframe. Also sandbox
        # top-level navigations to a view URL: those must not become first-party
        # NapAtri console script execution.
        headers.update({
            "Content-Type": payload.content_type,
            "X-Frame-Options": "SAMEORIGIN",
            "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-downloads; frame-ancestors 'self'; object-src 'none'; base-uri 'none'",
        })
        body = payload.content.encode("utf-8") if isinstance(payload.content, str) else payload.content
        return web.Response(body=body, headers=headers)

    async def sdk(self, req):
        token = req.query.get("asset_token", "")
        self.claims(token)
        try:
            return self.asset_response(await self.service.serve_bridge_sdk(
                asset_token=token, jwt_secret=self.jwt_secret, locale="zh-CN", theme=self.theme(req),
            ))
        except PluginPageServiceError as error:
            return web.Response(text=error.public_message, status=error.status_code)

    async def asset(self, req):
        token = req.match_info["token"]
        claims, plugin = self.claims(token)
        view = req.match_info["view"]
        if (plugin.name != req.match_info["plugin"] or claims.get("page_name") != view
                or req.query.get("asset_token", token) != token):
            raise web.HTTPForbidden(text="Plugin view session does not match this asset.")
        try:
            return self.asset_response(await self.service.serve_page_content(
                plugin_name=plugin.name, view_name=view, asset_path=req.match_info.get("asset", ""),
                asset_token=token, jwt_secret=self.jwt_secret, username=LOCAL_OPERATOR,
                locale="zh-CN", theme=self.theme(req),
            ))
        except PluginPageServiceError as error:
            return web.Response(text=error.public_message, status=error.status_code)

    @staticmethod
    async def read_body(req):
        if req.content_length is not None and req.content_length > MAX_PAGE_BODY:
            raise web.HTTPRequestEntityTooLarge(max_size=MAX_PAGE_BODY, actual_size=req.content_length)
        body = bytearray()
        async for chunk in req.content.iter_chunked(65536):
            body.extend(chunk)
            if len(body) > MAX_PAGE_BODY:
                raise web.HTTPRequestEntityTooLarge(max_size=MAX_PAGE_BODY, actual_size=len(body))
        return bytes(body)

    async def api(self, req):
        token = req.match_info["token"]
        _, plugin = self.claims(token)
        endpoint = req.match_info["endpoint"]
        parts = endpoint.split("/")
        if not endpoint or any(not p or p in (".", "..") or "\\" in p or "\x00" in p for p in parts):
            raise web.HTTPBadRequest(text="Invalid plugin-relative endpoint.")
        # Match the real registered callback and HTTP method, not a general
        # Dashboard, filesystem, command, or network proxy. The owner is derived
        # by AstrBot itself; never use a plugin name supplied in the API body.
        relative = plugin.name + "/" + endpoint
        registration = _match_registered_web_api(
            self.lifecycle.star_context.registered_web_apis, relative, req.method,
        )
        if not registration:
            return web.json_response({"status": "error", "message": "原插件没有注册该接口。"}, status=404)
        handler, path_values = registration
        if plugin_id_for_callback(handler) != plugin.plugin_id:
            return web.json_response({"status": "error", "message": "原插件接口归属不匹配。"}, status=403)
        body = await self.read_body(req)
        # Do not expose NapAtri's IPC credential or console headers to callbacks.
        headers = [(k.lower().encode("latin-1"), v.encode("latin-1"))
                   for k, v in req.headers.items() if k.lower() in ("content-type", "accept")]
        headers.append((b"content-length", str(len(body)).encode("ascii")))
        path = "/api/v1/plugins/extensions/" + relative
        scope = {
            "type": "http", "asgi": {"version": "3.0", "spec_version": "2.4"},
            "http_version": "1.1", "method": req.method, "scheme": "http",
            "path": path, "raw_path": path.encode("utf-8"), "root_path": "",
            "query_string": req.rel_url.raw_query_string.encode("ascii"),
            "headers": headers, "client": ("127.0.0.1", 0),
            "server": ("127.0.0.1", 80), "app": self.request_app,
        }
        received = False

        async def receive():
            nonlocal received
            if not received:
                received = True
                return {"type": "http.request", "body": body, "more_body": False}
            while req.transport and not req.transport.is_closing():
                await asyncio.sleep(0.25)
            return {"type": "http.disconnect"}

        request = Request(scope, receive)
        plugin_request = PluginRequest(request, path_params=path_values,
                                       plugin_name=plugin.name, username=LOCAL_OPERATOR)
        g_obj = DashboardRequestState()
        g_obj.username = LOCAL_OPERATOR
        outgoing = None

        async def send(message):
            nonlocal outgoing
            if message["type"] == "http.response.start":
                allowed = {"content-type", "content-disposition", "content-length", "cache-control"}
                result_headers = {k.decode("latin-1"): v.decode("latin-1")
                                  for k, v in message.get("headers", []) if k.decode("latin-1").lower() in allowed}
                outgoing = web.StreamResponse(status=message["status"], headers=result_headers)
                await outgoing.prepare(req)
            elif message["type"] == "http.response.body" and outgoing is not None:
                if message.get("body"):
                    await outgoing.write(message["body"])
                if not message.get("more_body", False):
                    await outgoing.write_eof()

        try:
            with bind_request_context(plugin_request), plugin_scope(plugin.plugin_id):
                result = await call_request_view(
                    request, self.adapter, handler, path_values, g_obj=g_obj,
                    quart_compat_path="/api/plug/" + quote(relative, safe="/"),
                )
                if not isinstance(result, Response):
                    result = JSONResponse(jsonable_encoder(result))
                await result(scope, receive, send)
            return outgoing
        except (ConnectionResetError, asyncio.CancelledError):
            raise
        except Exception as error:
            # Keep diagnostics free of body, identity, memory and credentials.
            print("Plugin view API error:", plugin.plugin_id, type(error).__name__, flush=True)
            if outgoing is not None:
                try:
                    await outgoing.write_eof()
                except ConnectionError:
                    pass
                return outgoing
            return web.json_response({"status": "error", "message": "原插件接口执行失败，详情见组件日志。"}, status=502)
        finally:
            await request.close()

    def routes(self):
        return [
            web.get("/view-entry", self.entry),
            web.get("/api/plugin/page/bridge-sdk.js", self.sdk),
            web.get(PAGE_ASSET_BASE + "/", self.asset),
            web.get(PAGE_ASSET_BASE + "/{asset:.*}", self.asset),
            *[web.route(method, PAGE_API_BASE, self.api) for method in ("GET", "POST", "PUT", "PATCH", "DELETE")],
        ]
