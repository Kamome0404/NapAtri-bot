# SPDX-License-Identifier: AGPL-3.0-or-later
"""Dispatch SDK host readiness separately from the verified platform lease.

No new IM task, cron service, replayed message, or authority to send. A
host-ready hook runs once per original registration even without a gateway.
"""
from __future__ import annotations

import asyncio
from collections import Counter
from dataclasses import dataclass
from typing import Awaitable, Callable

PROTOCOL = "napatri-platform-lifecycle-v1"
HOST_STARTUP_PROTOCOL = "napatri-sdk-host-startup-v1"
PHASES = ("platform", "startup")


@dataclass(frozen=True, slots=True)
class ReadyHook:
    plugin: str
    name: str
    registration: object
    invoke: Callable[[], Awaitable[bool]]


def registered_hooks(phase):
    from astrbot.core.star.star import star_map
    from astrbot.core.star.star_handler import EventType, star_handlers_registry
    from astrbot.core.utils.plugin_scope import plugin_scope

    event = EventType.OnPlatformLoadedEvent if phase == "platform" else EventType.OnAstrBotLoadedEvent
    for handler in star_handlers_registry.get_handlers_by_event_type(event):
        plugin = star_map.get(handler.handler_module_path)
        if not plugin or plugin.reserved or not plugin.activated or not plugin.plugin_id or plugin.star_cls is None:
            continue
        supported = plugin.support_platforms
        if phase == "platform" and supported and not any(str(kind).lower() in ("all", "aiocqhttp", "napatri") for kind in supported):
            continue

        async def invoke(metadata=handler, owner=plugin, instance=plugin.star_cls):
            if (star_map.get(metadata.handler_module_path) is not owner or not owner.activated
                    or owner.star_cls is not instance or not metadata.enabled
                    or star_handlers_registry.get_handler_by_full_name(metadata.handler_full_name) is not metadata):
                return False
            with plugin_scope(owner.plugin_id):
                await metadata.handler()
            return True

        yield ReadyHook(plugin.name, handler.handler_full_name, handler, invoke)


class ReadyHookDispatch:
    def __init__(self, is_verified, handlers=registered_hooks, *, timeout=8.0):
        self._is_verified = is_verified
        self._handlers = handlers
        self._timeout = timeout
        self._connection = None
        self._worker = None
        self._workers = set()
        self._serial = asyncio.Lock()
        self._startup_seen = {}
        self._host_worker = None
        self._host_wake = asyncio.Event()
        self._startup_state = "idle"
        self._settled = False
        self._closed = False
        self.generations = self.dispatch_errors = 0
        self.stats = {phase: Counter(started=0, completed=0, failed=0, interrupted=0) for phase in PHASES}
        self.completed_by_plugin = {phase: Counter() for phase in PHASES}

    def status(self):
        return {
            "protocol": PROTOCOL, "generation": self.generations,
            "startupProtocol": HOST_STARTUP_PROTOCOL, "startupState": self._startup_state,
            "state": "unbound" if self._connection is None else "settled" if self._settled else "notifying",
            "dispatchErrors": self.dispatch_errors,
            "hooks": {phase: {**self.stats[phase], "completedByPlugin": dict(self.completed_by_plugin[phase])}
                      for phase in PHASES},
        }

    def start_host(self, *, grace=3.0):
        """Let an already arriving platform be notified first, but never require it."""
        if self._closed:
            return None
        if self._host_worker is None:
            self._startup_state = "waiting"
            self._host_worker = asyncio.create_task(self._dispatch_host(grace), name="napatri_host_ready")
            self._workers.add(self._host_worker)
            self._host_worker.add_done_callback(self._done)
        return self._host_worker

    def attach(self, socket, lease):
        if self._closed or not self._is_verified(socket, lease):
            return None
        if self._connection is not None:
            if self._connection[0] is socket and self._connection[1] == lease:
                return self._worker  # Repeated handshake for this login, not a new load.
            self.detach(self._connection[0])
        token = socket, lease
        self._connection = token
        self.generations += 1
        self._settled = False
        worker = self._worker = asyncio.create_task(self._dispatch(token), name="napatri_platform_ready")
        self._workers.add(worker)
        worker.add_done_callback(self._done)
        return worker

    def detach(self, socket):
        if self._connection is not None and self._connection[0] is socket:
            self._connection = None
            self._settled = False
            worker, self._worker = self._worker, None
            if worker is not None and not worker.done():
                worker.cancel()

    def _current(self, token):
        return not self._closed and self._connection is token and self._is_verified(*token)

    def _done(self, task):
        self._workers.discard(task)
        if not task.cancelled() and (error := task.exception()) is not None:
            self.dispatch_errors += 1
            print("AstrBot ready hook dispatch:", type(error).__name__, flush=True)

    async def _phase(self, phase, seen, current):
        stats = self.stats[phase]
        for hook in self._handlers(phase):
            if not current():
                return
            key = hook.plugin, hook.name
            if seen.get(key) is hook.registration:
                continue
            # A failed/interrupted hook may already have changed state.
            seen[key] = hook.registration
            stats["started"] += 1
            try:
                async with asyncio.timeout(self._timeout):
                    executed = await hook.invoke()
            except asyncio.CancelledError:
                if not current() or asyncio.current_task().cancelling():
                    stats["interrupted"] += 1
                    raise
                stats["failed"] += 1
            except Exception as error:
                stats["failed"] += 1
                print("AstrBot ready hook:", phase, type(error).__name__, flush=True)
            else:
                if not current():
                    stats["interrupted"] += 1
                    return
                if executed:
                    stats["completed"] += 1
                    self.completed_by_plugin[phase][hook.plugin] += 1
                else:
                    stats["skipped"] += 1

    async def _dispatch(self, token):
        # Serializes a still-cleaning old platform generation with a new one.
        async with self._serial:
            await self._phase("platform", {}, lambda: self._current(token))
            if self._current(token):
                self._settled = True
                self._host_wake.set()

    async def _dispatch_host(self, grace):
        # This worker belongs to the host, not the OneBot socket. Even a
        # never-connected installation (or one using another platform) starts.
        if grace > 0:
            try:
                async with asyncio.timeout(grace):
                    await self._host_wake.wait()
            except TimeoutError:
                pass
        async with self._serial:
            if not self._closed:
                self._startup_state = "notifying"
                await self._phase("startup", self._startup_seen, lambda: not self._closed)
                if not self._closed:
                    self._startup_state = "settled"

    async def close(self):
        self._closed = True
        if self._connection is not None:
            self.detach(self._connection[0])
        if self._host_worker is not None and not self._host_worker.done():
            self._host_worker.cancel()
        if self._workers:
            await asyncio.wait(tuple(self._workers), timeout=1.0)
