# SPDX-License-Identifier: AGPL-3.0-or-later
"""Optional Windows-local host for original AstrBot plugins and native views."""
import asyncio
import hashlib
import hmac
import importlib.metadata
import json
import os
import re
import secrets
import sys
from contextlib import aclosing, nullcontext
from functools import wraps
from pathlib import Path

VERSION = "4.30.3"
PROTOCOL = "napatri-astrbot-v1"
MAX_TEXT = 1600
GITHUB = re.compile(r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/tree/[A-Za-z0-9_./-]+)?/?\Z")
OPAQUE = re.compile(r"[a-f0-9]{32}\Z")


def state_dir():
    return Path(__file__).resolve().parents[2] / "bot" / "data" / "astrbot-compat"


def bridge_file(root, name, value):
    path = root / name
    scratch = root / (".bridge-" + secrets.token_hex(8))
    try:
        with scratch.open("x", encoding="utf-8") as fp:
            json.dump(value, fp, ensure_ascii=False)
        scratch.replace(path)
    finally:
        scratch.unlink(missing_ok=True)


def configure(root):
    if root.is_symlink() or root.is_junction():
        raise RuntimeError("The component data directory cannot be a link.")
    for name in ("data", "data/plugins", "data/config", "data/site-packages", "temp"):
        (root / name).mkdir(parents=True, exist_ok=True)
    os.environ.update(
        ASTRBOT_ROOT=str(root), TEMP=str(root / "temp"), TMP=str(root / "temp"),
        PIP_DISABLE_PIP_VERSION_CHECK="1", PIP_NO_CACHE_DIR="1",
        PIP_INDEX_URL="https://pypi.org/simple", PYTHONUTF8="1",
    )
    # AstrBot imports its data modules against ASTRBOT_ROOT. No QQ platform,
    # external backend, chat history or model configuration is imported.
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    sys.path.append(str(root / "data/site-packages"))
    source_config = root / "data" / "cmd_config.json"
    if not source_config.exists():
        with source_config.open("x", encoding="utf-8") as f:
            json.dump({"platform": [], "provider": [], "dashboard": {"enable": False}, "log_level": "WARNING", "pypi_index_url": "https://pypi.org/simple"}, f)


def bind_targeted_plugin_loader(manager, owned_tasks=None):
    """Keep AstrBot's install transaction, but load with a fresh directory view."""
    load = manager.load

    @wraps(load)
    async def load_with_fresh_imports(specified_module_path=None, specified_dir_name=None, ignore_version_check=False):
        if specified_dir_name is not None:
            # AstrBot calls this after moving the extracted package and awaiting
            # dependencies. exFAT can leave data/plugins' mtime unchanged, so
            # FileFinder would otherwise keep the pre-install directory listing.
            importlib.invalidate_caches()
        with owned_tasks.loading() if owned_tasks is not None else nullcontext():
            success, error = await load(
                specified_module_path=specified_module_path,
                specified_dir_name=specified_dir_name,
                ignore_version_check=ignore_version_check,
            )
        if success and specified_dir_name is not None and not any(
            star.root_dir_name == specified_dir_name and not star.reserved
            for star in manager.context.get_all_stars()
        ):
            # AstrBot can return True when the scanner matched no entry point.
            # Keep its normal failed-install bookkeeping instead of claiming OK.
            return False, "AstrBot 未登记目标插件，请检查它的入口文件和元数据。"
        return success, error

    manager.load = load_with_fresh_imports


async def serve(root):
    from aiohttp import web
    from astrbot.api.event import AstrMessageEvent
    from astrbot.api.message_components import Plain
    from astrbot.api.platform import AstrBotMessage, MessageMember, MessageType, PlatformMetadata
    from astrbot.core import LogBroker, db_helper
    from astrbot.core.core_lifecycle import AstrBotCoreLifecycle
    from astrbot.core.pipeline.context import call_handler
    from astrbot.core.platform.astr_message_event import event_context
    from astrbot.core.provider.entities import ProviderRequest
    from astrbot.core.star.star import star_map
    from astrbot.core.star.star_handler import EventType, star_handlers_registry
    from astrbot.core.utils.plugin_scope import plugin_scope
    from astrbot.dashboard.services.config_service import ConfigFileService
    from astrbot.dashboard.services.plugin_service import PluginService, PluginServiceError
    # -I excludes the script directory; import only the bundled adapter here.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from native_views import NativePluginViews, VIEW_LEASE_PROTOCOL
    from native_runtime import NativeRuntime
    from native_provider_services import check_host_config
    from native_command_reply import UnsupportedCommandReply
    from native_command_discovery import PROTOCOL as COMMAND_DISCOVERY, declarations, select_command
    from native_hook_registry import current_hook, registered_hooks
    from native_plugin_tasks import OwnedPluginTasks

    class PluginHostLifecycle(AstrBotCoreLifecycle):
        # The SDK assigns its manager before loading plugins. Bind this one
        # host's Context then, so the official constructor/initialize scopes
        # are still present when a plugin registers a coroutine.
        @property
        def plugin_manager(self):
            return self._installed_plugin_manager

        @plugin_manager.setter
        def plugin_manager(self, manager):
            self._installed_plugin_manager = manager
            self.owned_plugin_tasks = OwnedPluginTasks(manager)

    lifecycle = PluginHostLifecycle(LogBroker(), db_helper)
    declared_services = check_host_config(lifecycle.astrbot_config)
    await lifecycle.initialize()
    manager = lifecycle.plugin_manager
    bind_targeted_plugin_loader(manager, lifecycle.owned_plugin_tasks)
    plugins = PluginService(lifecycle, manager)
    plugin_config = ConfigFileService(lifecycle)
    native_views = NativePluginViews(lifecycle)
    terminate = manager._terminate_plugin  # Includes the existing owned-task cleanup.

    @wraps(terminate)
    async def terminate_with_view_revoke(plugin):
        with native_views.retiring_plugin(plugin):
            return await terminate(plugin)

    manager._terminate_plugin = terminate_with_view_revoke
    native_runtime = NativeRuntime(lifecycle, declared_services=declared_services)

    async def retry_failed_plugins(rounds=2, base_delay=0.8):
        """NapAtri: tolerate plugin files/deps settling just after an install."""
        for attempt in range(rounds):
            names = [name for name in list(getattr(manager, "failed_plugin_dict", {}))]
            if not names:
                return
            await asyncio.sleep(base_delay * (attempt + 1))
            # 2026-12-08: a plugin dir may be newer than the importer's cache.
            importlib.invalidate_caches()
            for name in names:
                try:
                    await manager.reload_failed_plugin(name)
                except Exception as error:
                    print(f"Plugin retry {name}: {type(error).__name__}", flush=True)

    await retry_failed_plugins()
    # Do not start AstrBot's IM event loop, autonomous jobs, or its web dashboard.
    # Its real loader, handlers, configuration and market services are still used.
    gate = asyncio.Lock()
    stop = asyncio.Event()
    key = secrets.token_hex(32)
    marker = secrets.token_hex(16)
    locale_config = lifecycle.astrbot_config
    platform = PlatformMetadata("napatri", "NapAtri command bridge", "napatri-commands", support_streaming_message=False, support_proactive_message=False)
    served = set()
    cache = {}
    is_cached = False
    catalog_lock = asyncio.Lock()

    def inventory_matcher(config=None):
        return declarations(registered_hooks(star_handlers_registry, star_map, EventType.AdapterMessageEvent, config))

    def registration_current(handler, owner, instance):
        return current_hook(star_handlers_registry, star_map, handler, owner, instance)

    def handlers():
        return inventory_matcher()[0]

    async def installed():
        current = handlers()
        return [{
            "id": p.plugin_id, "name": p.name, "title": p.display_name or p.name,
            "version": p.version, "author": p.author, "desc": p.short_desc or p.desc,
            "enabled": p.activated, "configurable": p.config is not None,
            "commands": sorted('/' + n for n, rows in current.items() if len(rows) == 1 and rows[0][1] is p),
            "verified": p.plugin_id in served,
            "pages": await native_views.describe(p),
            "standaloneViews": native_views.standalone_views(p),
        } for p in manager.context.get_all_stars() if p.name and not p.reserved and p.root_dir_name]

    class CommandReply:
        def __init__(self):
            self.text = []
            self.unsupported = False

        async def send(self, chain):
            self.collect(chain)

        def collect(self, chain):
            parts = getattr(chain, "chain", None)
            if not isinstance(parts, list) or any(not isinstance(p, Plain) for p in parts):
                self.unsupported = True
                return
            if len(self.text) < 8:
                text = ''.join(p.text for p in parts if isinstance(p.text, str)).strip()
                if text:
                    self.text.append(text[:MAX_TEXT])

    async def invoke(data):
        raw = data.get("text")
        kind, peer, scope, nonce = (data.get(x) for x in ("kind", "peer", "scope", "nonce"))
        native = "native" in data
        discover = native and data.get("discover") is True
        if (kind not in ("private", "group") or not isinstance(raw, str) or not raw.startswith('/') or len(raw) > 500
                or not isinstance(nonce, str) or not OPAQUE.fullmatch(nonce)
                or not native and not all(isinstance(v, str) and OPAQUE.fullmatch(v) for v in (peer, scope))):
            return {"ok": False, "state": "invalid_command"}
        line = raw[1:].strip()
        plugin = None
        reply = CommandReply()
        event, writer = None, None
        try:
            if native:
                event = await native_runtime.onebot.command_event(data["native"], kind, raw)
                if event is None:
                    return {"ok": True, "state": "no_match" if discover else "native_unavailable", "nonce": nonce}
                effective = manager.context.get_config(umo=event.unified_msg_origin)
            else:
                notice = AstrBotMessage()
                notice.type = MessageType.GROUP_MESSAGE if kind == "group" else MessageType.FRIEND_MESSAGE
                notice.self_id = "napatri"
                notice.session_id = scope
                notice.group_id = scope if kind == "group" else ""
                notice.message_id = nonce
                notice.sender = MessageMember(user_id=peer, nickname="NapAtri 成员")
                notice.message_str = line
                notice.message = [Plain(line)]
                notice.raw_message = None
                event = AstrMessageEvent(line, notice, platform, scope)
                event.is_wake = event.is_at_or_wake_command = True
                event.role = "member"
                effective = locale_config
            event.set_extra("_napatri_non_dispatch_event", True)
            event.send = reply.send
            selected = select_command(event,effective,*inventory_matcher(effective),native=native,recheck=registration_current)
            if selected.state not in ("matched", "help"):
                return {"ok": True, "state": selected.state, "nonce": nonce}
            handler, plugin = selected.handler, selected.owner
            event.plugins_name = [plugin.name]
            with event_context(event), plugin_scope(plugin.plugin_id):
                if not registration_current(handler,plugin,plugin.star_cls):
                    return {"ok": True, "state": "no_match", "nonce": nonce}
                if native and "replyTicket" in data["native"]:
                    writer = native_runtime.onebot.open_command_reply(event, data["native"], component_root=root, plugin=plugin)
                    if writer is None:
                        return {"ok": True, "state": "no_match" if discover else "native_unavailable", "nonce": nonce}
                    event.send = writer.send
                if selected.state == "help":
                    from astrbot.core.message.message_event_result import MessageEventResult
                    result = MessageEventResult(chain=[Plain(text=selected.text)])
                    if writer:
                        await writer.send(result)
                        return {"ok": True, "state": "handled", "nonce": nonce}
                    reply.collect(result)
                    return {"ok": True, "state": "reply", "nonce": nonce, "text": '\n'.join(reply.text)[:MAX_TEXT]}
                event.set_extra("activated_handlers", [handler])
                params = selected.params or {}
                event.set_extra("handlers_parsed_params", {handler.handler_full_name: params})
                event.set_extra("parsed_params", params)
                model_considered = False
                async with asyncio.timeout(28 if writer else 5), aclosing(call_handler(event, handler.handler, **params)) as run:
                    async for yielded in run:
                        result = event.get_result()
                        if result is not None:
                            if writer:
                                await writer.send(result)
                            else:
                                reply.collect(result)
                            event.clear_result()
                        if isinstance(yielded, ProviderRequest) and writer:
                            if not model_considered and not writer.attempted:
                                model_considered = True
                                await native_runtime.command_models.execute(event,writer,plugin,yielded)
                            # A valid command lane never starts another model
                            # for a later yield or after its own direct reply.
                        elif yielded is not None:
                            reply.unsupported = True
                if event.get_result() is not None:
                    if writer:
                        await writer.send(event.get_result())
                    else:
                        reply.collect(event.get_result())
        except UnsupportedCommandReply:
            return {"ok": True, "state": "unsupported_result", "nonce": nonce}
        except ValueError:
            return {"ok": True, "state": "argument_error", "nonce": nonce, **({"plugin": plugin.plugin_id} if plugin else {})}
        except TimeoutError:
            return {"ok": True, "state": "timed_out", "nonce": nonce}
        except Exception as error:
            # Do not include input text, access tokens, traceback or paths in IPC replies.
            print("Plugin command error:", plugin.plugin_id if plugin else "selection", type(error).__name__, flush=True)
            return {"ok": True, "state": "plugin_error", "nonce": nonce}
        finally:
            if writer:
                native_runtime.onebot.close_command_reply(event)
                if writer.confirmed:
                    native_runtime.onebot.sent_commands += 1
                    served.add(plugin.plugin_id)
        if reply.unsupported:
            return {"ok": True, "state": "unsupported_result", "nonce": nonce}
        if writer:
            return {"ok": True, "state": "handled", "nonce": nonce, "plugin": plugin.plugin_id}
        text = '\n'.join(reply.text).strip()[:MAX_TEXT]
        if text:
            served.add(plugin.plugin_id)
        return {"ok": True, "state": "reply" if text else "handled", "text": text, "nonce": nonce, "plugin": plugin.plugin_id}

    @web.middleware
    async def authenticate(req, handler):
        # The browser never receives this per-process credential or the host port.
        # Native Provider clients have a different model-only credential. This
        # exception names exactly chat completions/model list; existing host
        # management and NapAtri authorization checks remain untouched.
        if req.remote == "127.0.0.1" and native_runtime.accepts_model_token(req):
            return await handler(req)
        if req.remote != "127.0.0.1" or not hmac.compare_digest(req.headers.get("Authorization", ""), "Bearer " + key):
            return web.json_response({"ok": False}, status=401)
        return await handler(req)

    async def identity(req):
        literal, regex = inventory_matcher()
        return web.json_response({"ok": True, "protocol": PROTOCOL, "version": VERSION, "instance": marker,
                                  "nativeViews": True, "viewLeaseProtocol": VIEW_LEASE_PROTOCOL, "nativeRuntime": native_runtime.status(),
                                  "commandDiscovery": COMMAND_DISCOVERY, "sdkRegexCommands": len(regex),
                                  "commands": sorted("/" + n for n in literal)})

    async def inventory(req):
        failed = getattr(manager, "failed_plugin_dict", {})
        return web.json_response({"ok": True, "plugins": await installed(), "failed": sorted(failed)[:80] if isinstance(failed, dict) else []})

    async def dispatch(req):
        data = await req.json()
        if not isinstance(data, dict):
            return web.json_response({"ok": False}, status=400)
        if gate.locked():
            state = "no_match" if data.get("discover") is True and "native" in data else "busy"
            return web.json_response({"ok": True, "state": state, "nonce": data.get("nonce")})
        async with gate:
            return web.json_response(await invoke(data))

    async def load_catalog(force):
        nonlocal cache, is_cached
        registry = plugins.build_registry_source(None)
        async with catalog_lock:
            if cache and not force:
                return
            snapshot = await asyncio.to_thread(plugins.load_plugin_cache, registry.cache_file)
            is_cached = bool(snapshot)
            if not snapshot or force:
                try:
                    snapshot, warning = await asyncio.wait_for(plugins.get_online_plugins(custom_registry=None, force_refresh=force), 17)
                    is_cached = bool(warning)
                except (TimeoutError, PluginServiceError):
                    if not snapshot:
                        raise
            entries = {}
            for raw_id, row in plugins.iter_market_plugin_entries(snapshot):
                if not isinstance(row, dict) or not isinstance(raw_id, str):
                    continue
                rid = raw_id if '/' in raw_id else f'{row.get("author", "")}/{row.get("name") or raw_id}'
                if len(rid) > 200 or not GITHUB.fullmatch(str(row.get("repo", ""))):
                    continue
                entries[rid] = row
            if not entries:
                raise ValueError('Empty registry')
            cache = entries

    async def market(req):
        # A previously downloaded official index remains browsable even when
        # upstream's MD5 check stalls. Refresh is explicit and bounded.
        try:
            await load_catalog(req.query.get('refresh') == '1')
        except (TimeoutError, PluginServiceError, ValueError):
            return web.json_response({"ok":False,"msg":"没有可读的官方市场缓存。请检查网络后点更新目录；已有插件仍可用。"}, status=503)
        query = req.query.get("q", "").strip().casefold()[:100]
        matches = []
        for rid, row in cache.items():
            values = [rid] + [str(row.get(x) or "") for x in ("display_name", "desc", "name")]
            if query and not any(query in s.casefold() for s in values):
                continue
            matches.append({"id": rid, "name": values[1] or values[3] or rid, "desc": values[2][:250],
                            "repo": row.get("repo"), "version": row.get("version"), "requires": row.get("astrbot_version"),
                            "platforms": row.get("support_platforms", [])})
        page = max(0, min(500, int(req.query.get("page", "0"))))
        return web.json_response({"ok": True, "total": len(matches), "page": page, "cached": is_cached, "plugins": matches[page*30:page*30+30]})

    async def manage(req):
        body = await req.json()
        if not isinstance(body, dict):
            return web.json_response({"ok": False}, status=400)
        action = req.match_info["action"]
        pid = body.get("id")
        async with gate:
            try:
                if action == "install":
                    if isinstance(pid, str) and pid in cache:
                        _, message = await plugins.install_plugin({"install_method":"market", "market_plugin_id":pid, "url":cache[pid]["repo"]})
                    else:
                        repo = body.get("repo")
                        if not isinstance(repo, str) or len(repo) > 220 or not GITHUB.fullmatch(repo):
                            return web.json_response({"ok":False,"msg":"请选择市场条目，或填有效 GitHub 仓库。"}, status=400)
                        _, message = await plugins.install_plugin({"url":repo, "repository_transport":"github"})
                elif action == "retry-failed":
                    await retry_failed_plugins(rounds=3, base_delay=0.8)
                    return web.json_response({"ok": True, "failed": sorted(getattr(manager, "failed_plugin_dict", {})), "plugins": await installed()})
                else:
                    matches = [p for p in manager.context.get_all_stars() if p.plugin_id == pid and not p.reserved and p.root_dir_name]
                    if len(matches) != 1:
                        return web.json_response({"ok":False,"msg":"未找到该插件，请刷新。"}, status=404)
                    p = matches[0]
                    if action == "enable":
                        if type(body.get("enabled")) is not bool:
                            return web.json_response({"ok":False,"msg":"启停值无效。"}, status=400)
                        _, message = await plugins.set_plugin_enabled({"name":p.name}, enabled=body["enabled"])
                        served.discard(pid)
                    elif action == "config":
                        if p.config is None:
                            return web.json_response({"ok":False,"msg":"这个插件没有配置表。"}, status=409)
                        if "values" not in body:
                            return web.json_response({"ok":True,"values":dict(p.config)})
                        values = body["values"]
                        if not isinstance(values, dict) or set(values)-set(p.config):
                            return web.json_response({"ok":False,"msg":"配置字段与原插件不一致。"}, status=400)
                        updated = {**dict(p.config), **values}
                        await plugin_config.save_plugin_configs(updated, p.name)
                        served.discard(pid)
                        message = "插件配置已保存并重载。"
                    else:
                        return web.json_response({"ok":False}, status=404)
                return web.json_response({"ok":True,"msg":message,"plugins":await installed()})
            except PluginServiceError as error:
                return web.json_response({"ok":False,"msg":getattr(error,"public_message",None) or "AstrBot 未确认该操作。"}, status=409)
            except Exception as error:
                print("Management error:", action, type(error).__name__, flush=True)
                return web.json_response({"ok":False,"msg":"AstrBot 未确认该操作，详情见组件日志。"}, status=502)

    async def quit_host(req):
        (root/'resume.json').unlink(missing_ok=True)
        asyncio.get_running_loop().call_later(.2, stop.set)
        return web.json_response({"ok":True,"msg":"插件组件准备退出。"})

    app = web.Application(middlewares=[authenticate], client_max_size=128*1024)
    app.add_routes([web.get('/status',identity),web.get('/plugins',inventory),web.get('/market',market),
                    web.post('/dispatch',dispatch),web.post('/stop',quit_host),web.post('/manage/{action}',manage)] + native_views.routes() + native_runtime.routes())
    runner = web.AppRunner(app, access_log=None, shutdown_timeout=1)
    await runner.setup()
    site = web.TCPSite(runner,"127.0.0.1",0)
    await site.start()
    port = runner.addresses[0][1]
    native_runtime.bind_address(port)
    bridge_file(root,"resume.json",{"protocol":PROTOCOL,"version":VERSION})
    bridge_file(root,"endpoint.json",{"protocol":PROTOCOL,"version":VERSION,"instance":marker,"pid":os.getpid(),"port":port,"token":key})
    try:
        native_runtime.plugin_clock.activate()
        lifecycle.owned_plugin_tasks.activate()
        native_runtime.ready_hooks.start_host()
        print(f"AstrBot {VERSION} plugin host ready (loopback only).", flush=True)
        await stop.wait()
    finally:
        (root/"endpoint.json").unlink(missing_ok=True)
        await native_runtime.close()
        await runner.cleanup()
        try:
            await asyncio.wait_for(lifecycle.stop(), 4)
        finally:
            await db_helper.engine.dispose()


if __name__ == '__main__':
    import msvcrt
    if importlib.metadata.version('astrbot') != VERSION:
        raise SystemExit(f"NapAtri requires AstrBot {VERSION} for this adapter.")
    root = state_dir()
    root.mkdir(parents=True, exist_ok=True)
    with (root/'host.lock').open('a+b') as lease:
        lease.seek(0)
        try:
            msvcrt.locking(lease.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            raise SystemExit("This NapAtri already has an AstrBot host.") from None
        configure(root)
        asyncio.run(serve(root))
