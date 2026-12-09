# SPDX-License-Identifier: AGPL-3.0-or-later
"""Lifecycle of coroutines registered through the installed SDK's Context."""
from __future__ import annotations

import asyncio
import inspect
from contextlib import contextmanager
from dataclasses import dataclass
from functools import wraps
from weakref import WeakSet

from astrbot.core.platform.astr_message_event import current_message_event
from astrbot.core.utils.plugin_scope import current_plugin_id, plugin_scope
from native_command_reply import COMMAND_MODEL_READONLY
from native_plugin_clock import CLOCK_SEND_SCOPE, clock_allows_send

PROTOCOL = "napatri-sdk-registered-tasks-v1"


def is_fresh(value):
    return inspect.iscoroutine(value) and inspect.getcoroutinestate(value) == inspect.CORO_CREATED


def close_fresh(value):
    if is_fresh(value):
        value.close()


@dataclass(eq=False, slots=True)
class Registration:
    coroutine: object
    plugin_id: str
    owner: object | None
    instance: object
    read_only: bool
    revoked: bool = False


class OwnedPluginTasks:
    """Run the SDK queue without starting AstrBot's IM/event bus or cron recovery."""
    def __init__(self, manager):
        self.manager = manager
        self.context = manager.context
        self.loop = asyncio.get_running_loop()
        self.pending = []
        self.running = {}
        self.seen = WeakSet()
        self.retired = {}
        self.flush_scheduled = False
        self.loading_depth = 0
        self.active = self.closed = False
        self.registered = self.unowned = self.skipped = self.started = self.completed = self.failed = self.cancelled = 0
        self._bind()

    def _bind(self):
        original_register = self.context.register_task
        original_terminate = self.manager._terminate_plugin
        # Own the queue of this Context alone, not the SDK's class list for
        # another Context (or a plugin's own asyncio tasks).
        self.context._register_tasks = []

        def commit(coroutine, desc, row):
            if not is_fresh(coroutine) or coroutine in self.seen:
                return
            self.seen.add(coroutine)
            if self.closed or row is None:
                self.unowned += int(row is None)
                self.skipped += int(self.closed and row is not None)
                close_fresh(coroutine)
                return
            try:
                result = original_register(coroutine, desc)
                self.context._register_tasks.remove(coroutine)
            except BaseException:
                close_fresh(coroutine)
                raise
            self.pending.append(row)
            self.registered += 1
            self._flush_soon()
            return result

        @wraps(original_register)
        def register(coroutine, desc):
            if not is_fresh(coroutine):
                return
            # Capture the caller scope before moving queue mutations to the
            # host loop. SDK callbacks may invoke the sync API from a worker.
            row = self.declaration(coroutine)
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                loop = None
            if loop is self.loop:
                return commit(coroutine, desc, row)
            try:
                self.loop.call_soon_threadsafe(commit, coroutine, desc, row)
            except RuntimeError:
                close_fresh(coroutine)

        @wraps(original_terminate)
        async def terminate(owner):
            await self.revoke(owner)
            return await original_terminate(owner)

        self.context.register_task = register
        self.manager._terminate_plugin = terminate

    def principal(self, plugin_id):
        matches = [owner for owner in self.context.get_all_stars() if owner.plugin_id == plugin_id]
        return matches[0] if len(matches) == 1 else None

    def declaration(self, coroutine):
        caller = current_plugin_id.get()
        if not isinstance(caller, str) or not caller:
            return None
        owner = self.principal(caller)
        if owner is not None and owner.reserved:
            return None
        instance = owner.star_cls if owner is not None else None
        # Constructors run under the original SDK plugin scope, but metadata
        # can still refer to the old instance during a reload. Prefer a bound
        # coroutine's actual receiver when the SDK has identified it.
        frame = coroutine.cr_frame
        candidate = frame.f_locals.get("self") if frame is not None else None
        if getattr(candidate, "plugin_id", None) == caller and getattr(candidate, "context", None) is self.context:
            instance = candidate
        if instance is None:
            return None
        readonly = current_message_event.get() is not None or COMMAND_MODEL_READONLY.get() or not clock_allows_send()
        return Registration(coroutine, caller, owner, instance, readonly)

    def current(self, row):
        if self.closed or row.revoked:
            return False
        owner = self.principal(row.plugin_id)
        retired = self.retired.get(id(owner))
        return (owner is not None and (row.owner is None or owner is row.owner) and not owner.reserved and owner.activated
                and owner.root_dir_name and owner.star_cls is row.instance
                and (retired is None or retired[1] is not row.instance)
                and not getattr(row.instance, "_terminating", False))

    @contextmanager
    def loading(self):
        self.loading_depth += 1
        try:
            yield
        finally:
            self.loading_depth -= 1
            self._flush_soon()

    def activate(self):
        if not self.closed:
            self.active = True
            self._flush_soon()

    def _flush_soon(self):
        if self.active and not self.closed and not self.loading_depth and not self.flush_scheduled:
            self.flush_scheduled = True
            self.loop.call_soon(self._flush)

    def _flush(self):
        self.flush_scheduled = False
        if not self.active or self.closed or self.loading_depth:
            return
        live_owners = {id(owner):owner for owner in self.context.get_all_stars()}
        self.retired = {key:row for key,row in self.retired.items()
                        if live_owners.get(key) is row[0] and row[0].star_cls is row[1]}
        queue, self.pending = self.pending, []
        for row in queue:
            if not self.current(row) or not is_fresh(row.coroutine):
                self.skipped += 1
                close_fresh(row.coroutine)
                continue
            task = self.loop.create_task(self._run(row), name="napatri_sdk_registered_task")
            self.running[task] = row
            task.add_done_callback(self._done)

    async def _run(self, row):
        if not self.current(row):
            self.skipped += 1
            close_fresh(row.coroutine)
            return
        self.started += 1
        event = current_message_event.set(None)
        readonly = COMMAND_MODEL_READONLY.set(row.read_only)
        authority = CLOCK_SEND_SCOPE.set(lambda: not row.read_only and self.current(row))
        try:
            with plugin_scope(row.plugin_id):
                await row.coroutine
            self.completed += 1
        finally:
            row.revoked = True  # Also expires copies of this task's send scope.
            CLOCK_SEND_SCOPE.reset(authority)
            COMMAND_MODEL_READONLY.reset(readonly)
            current_message_event.reset(event)

    def _done(self, task):
        row = self.running.pop(task, None)
        if row is None:
            return
        row.revoked = True
        close_fresh(row.coroutine)  # Cancelled before the coroutine first ran.
        if task.cancelled():
            self.cancelled += 1
        elif (error := task.exception()) is not None:
            self.failed += 1
            print("AstrBot registered task:", type(error).__name__, flush=True)

    async def revoke(self, owner):
        instance = owner.star_cls
        if instance is None:
            return
        self.retired[id(owner)] = (owner, instance)
        kept = []
        for row in self.pending:
            if row.instance is instance and row.plugin_id == owner.plugin_id:
                row.revoked = True
                self.skipped += 1
                close_fresh(row.coroutine)
            else:
                kept.append(row)
        self.pending = kept
        await self._cancel(lambda row: row.instance is instance and row.plugin_id == owner.plugin_id)

    async def _cancel(self, match):
        selected = []
        for task, row in tuple(self.running.items()):
            if match(row):
                row.revoked = True
                if task is not asyncio.current_task() and not task.done():
                    if not task.cancelling():
                        task.cancel()
                    selected.append(task)
        if selected:
            await asyncio.wait(selected, timeout=1.0)

    async def close(self):
        self.closed = True
        for row in self.pending:
            row.revoked = True
            self.skipped += 1
            close_fresh(row.coroutine)
        self.pending.clear()
        await self._cancel(lambda _row: True)

    def status(self):
        return {"protocol": PROTOCOL, "state": "closed" if self.closed else "active" if self.active else "waiting",
                "registered": self.registered, "started": self.started, "running": len(self.running),
                "pending": len(self.pending), "unowned": self.unowned, "skipped": self.skipped,
                "completed": self.completed, "failed": self.failed, "cancelled": self.cancelled,
                "requiresChatPlatform": False, "directSend": False}
