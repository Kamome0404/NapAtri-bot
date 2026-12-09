# SPDX-License-Identifier: AGPL-3.0-or-later
"""Run owned plugin callbacks on the SDK's existing in-process clock."""
from __future__ import annotations

import asyncio
import inspect
from contextvars import ContextVar
from dataclasses import dataclass
from weakref import WeakKeyDictionary

from apscheduler.schedulers.base import STATE_PAUSED, STATE_RUNNING, STATE_STOPPED
from apscheduler.util import iscoroutinefunction_partial
from astrbot.core.cron.manager import CronJobManager
from astrbot.core.platform.astr_message_event import current_message_event
from astrbot.core.utils.plugin_scope import current_plugin_id, plugin_id_for_callback, plugin_scope
from native_command_reply import COMMAND_MODEL_READONLY

PROTOCOL = "napatri-sdk-owned-clock-v1"
CLOCK_SEND_SCOPE = ContextVar("napatri_scheduled_send_scope", default=None)


def clock_allows_send():
    current = CLOCK_SEND_SCOPE.get()
    try:
        return current is None or current() is True
    except Exception:
        return False


class ScheduleScopeError(ValueError):
    pass


@dataclass(frozen=True, slots=True)
class JobScope:
    owner: object
    instance: object
    plugin_id: str | None
    read_only: bool


class OwnedPluginClock:
    """No default job synthesis, DB recovery, active-agent wakeup or platform loop."""
    def __init__(self, manager, owners):
        self.manager = manager
        self.scheduler = manager.scheduler
        self.owners = owners
        self._add = self.scheduler.add_job
        self._modify = self.scheduler.modify_job
        self._signature = inspect.signature(self._add)
        self._wrappers = WeakKeyDictionary()
        self.started = self.closed = False
        self.runs = self.returned = self.denied = 0

    def _known_wrapper(self, func):
        return self._wrappers.get(func) if inspect.isfunction(func) else None

    def _principal(self, identity):
        if not isinstance(identity, str) or not identity:
            return None
        matches = [owner for owner in self.owners() if owner.plugin_id == identity]
        if len(matches) == 1 and matches[0].root_dir_name and not matches[0].reserved:
            return matches[0]
        return None

    def _current(self, scope):
        plugin = scope.owner
        return (not self.closed and plugin is not None and plugin is self._principal(scope.plugin_id)
                and plugin.activated and scope.instance is not None and plugin.star_cls is scope.instance
                and not getattr(scope.instance, "_terminating", False))

    def _wrap(self, func, args=(), *, inherited=None):
        if not callable(func):
            raise ScheduleScopeError("The bridge schedules actual registered callbacks, not import references")
        if self._known_wrapper(func) is not None:
            raise ScheduleScopeError("A private scheduling grant cannot be reused by another job")
        native = (getattr(func, "__self__", None) is self.manager
                  and getattr(func, "__func__", None) is CronJobManager._run_job)
        native_id = args[0] if native and len(args) == 1 and isinstance(args[0], str) else None
        owned_callback = self.manager._basic_handlers.get(native_id) if native else func
        identity = plugin_id_for_callback(owned_callback) if owned_callback is not None else None
        registering = current_plugin_id.get()
        owner = self._principal(identity) if not registering or registering == identity else None
        if inherited is not None and inherited.owner is not None and owner is not inherited.owner:
            raise ScheduleScopeError("A scheduled callback cannot change plugin ownership")
        read_only = (current_message_event.get() is not None or COMMAND_MODEL_READONLY.get()
                     or not clock_allows_send() or inherited is not None and inherited.read_only)
        scope = JobScope(owner, owner.star_cls if owner else None, identity, read_only)
        is_async = iscoroutinefunction_partial(func)

        async def dispatch(*call_args, **call_kwargs):
            if not self._current(scope):
                self.denied += 1
                return
            if native:
                # Keep the SDK's BasicCronJob bookkeeping. A saved or substituted
                # active Agent job must not enter its autonomous wakeup path.
                if (call_args != (native_id,) or call_kwargs
                        or self.manager._basic_handlers.get(native_id) is not owned_callback):
                    self.denied += 1
                    return
                job = await self.manager.db.get_cron_job(native_id)
                if not job or job.job_type != "basic" or not job.enabled or not self._current(scope):
                    self.denied += 1
                    return
            event_token = current_message_event.set(None)
            send_token = COMMAND_MODEL_READONLY.set(scope.read_only or COMMAND_MODEL_READONLY.get())
            clock_token = CLOCK_SEND_SCOPE.set(lambda: not COMMAND_MODEL_READONLY.get() and self._current(scope))
            try:
                with plugin_scope(scope.plugin_id):
                    self.runs += 1
                    if is_async:
                        value = await func(*call_args, **call_kwargs)
                    else:
                        value = await asyncio.to_thread(func, *call_args, **call_kwargs)
                    self.returned += 1
                    return value
            finally:
                CLOCK_SEND_SCOPE.reset(clock_token)
                COMMAND_MODEL_READONLY.reset(send_token)
                current_message_event.reset(event_token)

        # Preserve the SDK scheduler's argument validation without making
        # a local capability closure serializable as the original callback.
        try:
            dispatch.__signature__ = inspect.signature(func)
        except (TypeError, ValueError):
            pass
        self._wrappers[dispatch] = scope
        return dispatch

    def add_job(self, func, *args, **kwargs):
        slot = self._signature.bind(func, *args, **kwargs)
        existing_id = slot.arguments.get("id")
        old = self.scheduler.get_job(existing_id, slot.arguments.get("jobstore")) if existing_id else None
        owner = self._known_wrapper(old.func) if old is not None else None
        slot.arguments["func"] = self._wrap(func, tuple(slot.arguments.get("args") or ()), inherited=owner)
        return self._add(*slot.args, **slot.kwargs)

    def modify_job(self, job_id, jobstore=None, **changes):
        if "func" in changes:
            old = self.scheduler.get_job(job_id, jobstore)
            if old is not None:
                changes["func"] = self._wrap(changes["func"], tuple(changes.get("args", old.args)),
                                             inherited=self._known_wrapper(old.func))
        return self._modify(job_id, jobstore, **changes)

    def activate(self):
        if self.closed or self.started:
            return
        previous = self.scheduler.state
        if previous == STATE_RUNNING:
            self.scheduler.pause()
        self.scheduler.add_job = self.add_job
        self.scheduler.modify_job = self.modify_job
        if previous == STATE_STOPPED:
            self.scheduler.start(paused=True)
        for job in self.scheduler.get_jobs():
            if self._known_wrapper(job.func) is None:
                self._modify(job.id, job._jobstore_alias, func=self._wrap(job.func, job.args))
        # The existing SDK's shutdown owns this clock. Do not call its
        # start()/sync_from_db(), which schedules persistent active-agent jobs.
        self.manager._started = True
        self.started = True
        if previous != STATE_PAUSED:
            self.scheduler.resume()

    def suspend(self):
        self.closed = True
        if self.started and self.scheduler.state == STATE_RUNNING:
            self.scheduler.pause()

    def status(self):
        jobs = self.scheduler.get_jobs()
        owned = sum(1 for job in jobs if (scope := self._known_wrapper(job.func)) is not None and self._current(scope))
        return {"protocol": PROTOCOL, "state": "running" if not self.closed and self.scheduler.state == STATE_RUNNING else "idle",
                "registered": len(jobs), "owned": owned, "runs": self.runs, "returned": self.returned,
                "denied": self.denied, "restoresPersistentJobs": False, "directSend": False}
