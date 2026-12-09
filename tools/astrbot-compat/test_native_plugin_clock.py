# SPDX-License-Identifier: AGPL-3.0-or-later
"""Run real APScheduler and the SDK's BasicCronJob dispatch without QQ I/O."""
import asyncio
import contextvars
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.core.cron.manager import CronJobManager
from astrbot.core.platform.astr_message_event import current_message_event
from astrbot.core.star.star import star_map
from astrbot.core.utils.plugin_scope import current_plugin_id, plugin_scope
from native_plugin_clock import OwnedPluginClock, ScheduleScopeError, clock_allows_send
from native_session_send import ConfiguredSessionDelivery

MODULE = "data.plugins.fixture_clock.main"


def due(delay=0.03):
    return datetime.now(UTC) + timedelta(seconds=delay)


class ClockRegression(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.owner = SimpleNamespace(plugin_id="fixture/clock", root_dir_name="fixture_clock", activated=True,
                                     reserved=False, star_cls=object())
        owner_patch = patch.dict(star_map, {MODULE: self.owner})
        owner_patch.start()
        self.addCleanup(owner_patch.stop)
        self.rows = {}

        async def create(**values):
            key = f"fixture-{len(self.rows)}"
            row = SimpleNamespace(job_id=key, run_once=False, **values)
            self.rows[key] = row
            return row

        async def update(key, **values):
            self.rows[key].__dict__.update(values)
            return self.rows[key]

        self.db = SimpleNamespace(list_cron_jobs=AsyncMock(), create_cron_job=create,
                                  get_cron_job=AsyncMock(side_effect=self.rows.get), update_cron_job=update)
        self.manager = CronJobManager(self.db)
        self.clock = OwnedPluginClock(self.manager, lambda: [self.owner])
        self.addAsyncCleanup(self.manager.shutdown)
        self.addCleanup(self.clock.suspend)

    async def test_existing_pending_sdk_job_returns_in_plugin_scope_without_a_platform(self):
        ready = asyncio.Event()
        actual = []

        async def callback(label):
            actual.append((label, current_plugin_id.get(), current_message_event.get(), clock_allows_send()))
            ready.set()

        callback.__module__ = MODULE
        self.manager.scheduler.add_job(callback, "date", args=["original schedule"], run_date=due())
        self.clock.activate()
        self.clock.activate()
        await asyncio.wait_for(ready.wait(), 1)
        self.assertEqual(actual, [("original schedule", self.owner.plugin_id, None, True)])
        self.assertEqual((self.clock.runs, self.clock.returned, self.clock.denied), (1, 1, 0))
        self.db.list_cron_jobs.assert_not_awaited()

    async def test_owned_basic_job_uses_sdk_status_and_unowned_agent_schedule_is_not_read(self):
        query = []
        event = asyncio.Event()

        async def callback(subject):
            query.append((subject, current_plugin_id.get()))
            event.set()

        callback.__module__ = MODULE
        self.clock.activate()
        with plugin_scope(self.owner.plugin_id):
            job = await self.manager.add_basic_job(name="basic job", cron_expression="0 0 * * *", handler=callback,
                                                   timezone="UTC", payload={"subject": "registered callback"})
        self.manager.scheduler.modify_job(job.job_id, next_run_time=due())
        self.manager.scheduler.add_job(self.manager._run_job, "date", args=["not-a-bound-basic-job"], run_date=due(0.01))
        await asyncio.wait_for(event.wait(), 1)
        self.assertEqual(query, [("registered callback", self.owner.plugin_id)])
        self.assertEqual(job.status, "completed")
        self.assertEqual(self.clock.denied, 1)
        self.assertNotIn(("not-a-bound-basic-job",), [call.args for call in self.db.get_cron_job.await_args_list])
        self.db.list_cron_jobs.assert_not_awaited()

    async def test_observation_context_cannot_borrow_background_even_after_clock_await(self):
        ready = asyncio.Event()
        actual = []
        send = ConfiguredSessionDelivery(SimpleNamespace())

        async def callback():
            try:
                await send.send(None, None, None, None)
            except ApiNotAvailable:
                actual.append("denied before transport")
            ready.set()

        callback.__module__ = MODULE
        self.clock.activate()
        token = current_message_event.set(object())
        try:
            with plugin_scope(self.owner.plugin_id):
                self.manager.scheduler.add_job(callback, "date", run_date=due())
        finally:
            current_message_event.reset(token)
        await asyncio.wait_for(ready.wait(), 1)
        self.assertEqual(actual, ["denied before transport"])
        self.assertEqual(send.denied, 1)

    async def test_reload_revokes_inherited_send_and_foreign_callback_cannot_replace_job(self):
        claimed = asyncio.Event()
        released = asyncio.Event()
        actual = []

        async def original():
            actual.append(contextvars.copy_context())
            claimed.set()
            await released.wait()

        async def unrelated():
            self.fail("different plugin callback executed")

        original.__module__ = MODULE
        self.clock.activate()
        with plugin_scope(self.owner.plugin_id):
            row = self.manager.scheduler.add_job(original, "interval", seconds=10, id="owned", next_run_time=due())
        with self.assertRaises(ScheduleScopeError):
            self.manager.scheduler.modify_job(row.id, func=unrelated)
        with self.assertRaises(ScheduleScopeError):
            self.manager.scheduler.add_job(unrelated, "date", id=row.id, replace_existing=True, run_date=due())
        await asyncio.wait_for(claimed.wait(), 1)
        self.assertTrue(actual[0].run(clock_allows_send))
        self.owner.star_cls = object()
        self.assertFalse(actual[0].run(clock_allows_send))
        released.set()
        self.clock.suspend()
        self.assertEqual(self.clock.status()["state"], "idle")
