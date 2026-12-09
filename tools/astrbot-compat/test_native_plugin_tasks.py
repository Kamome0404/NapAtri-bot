# SPDX-License-Identifier: AGPL-3.0-or-later
"""Use the installed SDK's deprecated Context registration, not a simulated event bus."""
import asyncio
import contextvars
import inspect
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from astrbot.core.platform.astr_message_event import current_message_event
from astrbot.core.star.context import Context
from astrbot.core.utils.plugin_scope import current_plugin_id, plugin_scope
from native_command_reply import COMMAND_MODEL_READONLY
from native_plugin_clock import clock_allows_send
from native_plugin_tasks import OwnedPluginTasks


class Instance:
    plugin_id = 'fixture/registered-task'

    def __init__(self, context):
        self.context = context

    async def run(self, fn):
        await fn()


class OriginalTasks(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.ctx = Context.__new__(Context)
        self.owner = SimpleNamespace(plugin_id=Instance.plugin_id, activated=True, reserved=False,
                                     star_cls=Instance(self.ctx), root_dir_name='sdk_fixture')
        self.ctx.get_all_stars = lambda: [self.owner]
        self.terminate = AsyncMock()
        self.manager = SimpleNamespace(context=self.ctx, _terminate_plugin=self.terminate)
        self.tasks = OwnedPluginTasks(self.manager)
        self.addAsyncCleanup(self.tasks.close)

    def register(self, coroutine):
        with plugin_scope(self.owner.plugin_id):
            self.ctx.register_task(coroutine, 'original declaration')

    async def test_sdk_registrations_wait_for_this_host_once_and_do_not_require_a_platform(self):
        trace, ready = [], asyncio.Event()
        async def job():
            trace.append((current_plugin_id.get(), current_message_event.get(), clock_allows_send()))
            ready.set()
        coroutine = self.owner.star_cls.run(job)
        self.register(coroutine)
        self.register(coroutine)
        await asyncio.sleep(0)
        self.assertEqual(trace, [])
        self.assertEqual(self.ctx._register_tasks, [])
        self.tasks.activate();self.tasks.activate()
        await asyncio.wait_for(ready.wait(), 1)
        self.assertEqual(trace, [(self.owner.plugin_id, None, True)])
        self.assertEqual((self.tasks.registered, self.tasks.started, self.tasks.completed), (1, 1, 1))
        self.assertFalse(self.tasks.status()['requiresChatPlatform'])

    async def test_hot_loading_defers_until_the_original_registered_instance_is_ready(self):
        self.tasks.activate()
        ready = asyncio.Event()
        async def job():
            ready.set()
        original = self.owner.star_cls
        replacement = Instance(self.ctx)
        with self.tasks.loading():
            self.register(replacement.run(job))
            await asyncio.sleep(0)
            self.assertFalse(ready.is_set())
            self.assertIs(self.owner.star_cls, original)
            self.owner.star_cls = replacement
        await asyncio.wait_for(ready.wait(), 1)
        self.assertEqual(self.tasks.started, 1)

    async def test_observer_registration_does_not_inherit_any_platform_write(self):
        ready = asyncio.Event()
        actual = []
        async def job():
            actual.append((current_message_event.get(), COMMAND_MODEL_READONLY.get(), clock_allows_send()))
            ready.set()
        token = current_message_event.set(object())
        try:
            self.register(self.owner.star_cls.run(job))
        finally:
            current_message_event.reset(token)
        self.tasks.activate()
        await asyncio.wait_for(ready.wait(), 1)
        self.assertEqual(actual, [(None, True, False)])

    async def test_unload_revokes_before_original_terminate_and_a_new_instance_can_register(self):
        began, done = asyncio.Event(), asyncio.Event()
        copied = []
        async def job():
            copied.append(contextvars.copy_context())
            began.set()
            try:
                await asyncio.Event().wait()
            finally:
                self.assertFalse(clock_allows_send())
                done.set()
        self.register(self.owner.star_cls.run(job))
        self.tasks.activate()
        await asyncio.wait_for(began.wait(), 1)
        self.assertTrue(copied[0].run(clock_allows_send))
        async def original_terminate(owner):
            self.assertIs(owner, self.owner)
            self.assertTrue(done.is_set())
            self.assertFalse(copied[0].run(clock_allows_send))
        self.terminate.side_effect = original_terminate
        await self.manager._terminate_plugin(self.owner)
        self.terminate.assert_awaited_once_with(self.owner)
        ready = asyncio.Event()
        async def second():
            ready.set()
        # A late coroutine of the retiring instance may not become a new task.
        self.register(self.owner.star_cls.run(lambda: asyncio.sleep(30)))
        self.owner.star_cls = Instance(self.ctx)
        self.register(self.owner.star_cls.run(second))
        await asyncio.wait_for(ready.wait(), 1)
        self.assertEqual((self.tasks.started, self.tasks.cancelled, self.tasks.skipped), (2, 1, 1))

    async def test_unowned_or_stopped_before_start_is_closed_without_execution(self):
        async def job():
            self.fail('did not own a live registration')
        outside = self.owner.star_cls.run(job)
        self.ctx.register_task(outside, 'no official plugin scope')
        pending = self.owner.star_cls.run(job)
        self.register(pending)
        await self.tasks.close()
        self.tasks.activate()
        self.assertEqual(inspect.getcoroutinestate(outside), 'CORO_CLOSED')
        self.assertEqual(inspect.getcoroutinestate(pending), 'CORO_CLOSED')
        self.assertEqual((self.tasks.unowned,self.tasks.skipped,self.tasks.started),(1,1,0))
