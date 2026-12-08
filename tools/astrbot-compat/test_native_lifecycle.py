# SPDX-License-Identifier: AGPL-3.0-or-later
"""Regression tests for callback order and verified platform generations."""
import asyncio
import unittest

from native_lifecycle import ReadyHook, ReadyHookDispatch


class ReadyHookDispatchTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.socket = object()
        self.live = None
        self.trace = []
        self.hooks = {"platform": [], "startup": []}
        self.dispatch = ReadyHookDispatch(lambda socket, lease: self.live == (socket, lease), self.hooks.get, timeout=0.10)
        self.addAsyncCleanup(self.dispatch.close)

    def add_hook(self, phase, name, action=None):
        async def invoke():
            self.trace.append(name)
            if action:
                await action()
            return True
        hook = ReadyHook("test_plugin", name, object(), invoke)
        self.hooks[phase].append(hook)
        return hook

    def attach(self, lease, socket=None):
        socket = self.socket if socket is None else socket
        self.live = (socket, lease)
        return self.dispatch.attach(socket, lease)

    async def test_platform_precedes_startup_and_only_platform_repeats_after_rebind(self):
        self.add_hook("platform", "platform")
        self.add_hook("startup", "startup")
        self.assertIsNone(self.dispatch.attach(self.socket, "unverified"))
        task = self.attach("first")
        self.assertIs(self.dispatch.attach(self.socket, "first"), task)
        await task
        self.assertEqual(self.trace, ["platform", "startup"])
        self.assertIs(self.dispatch.attach(self.socket, "first"), task)
        peer = object()
        await self.attach("second", peer)
        self.dispatch.detach(self.socket)  # Detached old peer cannot unbind new login.
        self.assertEqual(self.trace, ["platform", "startup", "platform"])
        state = self.dispatch.status()
        self.assertEqual(state["state"], "settled")
        self.assertEqual(state["generation"], 2)
        self.assertEqual(state["hooks"]["startup"]["completedByPlugin"], {"test_plugin": 1})
        self.assertEqual(state["hooks"]["platform"]["completed"], 2)

    async def test_disconnect_cancels_pending_callback_and_new_lease_gets_original_hooks(self):
        began = asyncio.Event()
        finish = asyncio.Event()

        async def waiting():
            began.set()
            await finish.wait()

        self.add_hook("platform", "waiting", waiting)
        self.add_hook("startup", "startup")
        old = self.attach("first")
        await began.wait()
        self.live = None
        self.dispatch.detach(self.socket)
        with self.assertRaises(asyncio.CancelledError):
            await old
        self.assertEqual(self.trace, ["waiting"])
        self.assertEqual(self.dispatch.status()["state"], "unbound")
        self.assertEqual(self.dispatch.status()["hooks"]["platform"]["interrupted"], 1)
        finish.set()
        await self.attach("second")
        self.assertEqual(self.trace, ["waiting", "waiting", "startup"])

    async def test_an_interrupted_startup_is_not_run_a_second_time_after_reconnect(self):
        began = asyncio.Event()

        async def starting():
            began.set()
            await asyncio.Event().wait()

        self.add_hook("platform", "platform")
        self.add_hook("startup", "partial", starting)
        self.add_hook("startup", "not-yet-started")
        old = self.attach("first")
        await began.wait()
        self.live = None
        self.dispatch.detach(self.socket)
        with self.assertRaises(asyncio.CancelledError):
            await old
        await self.attach("second")
        self.assertEqual(self.trace, ["platform", "partial", "platform", "not-yet-started"])
        state = self.dispatch.status()["hooks"]["startup"]
        self.assertEqual((state["started"], state["completed"], state["interrupted"]), (2, 1, 1))

    async def test_failure_does_not_starve_next_callback_or_fake_completion(self):
        async def fail():
            raise RuntimeError("synthetic callback error")

        self.add_hook("platform", "failed", fail)
        self.add_hook("platform", "sibling")
        self.add_hook("startup", "startup")
        await self.attach("ready")
        state = self.dispatch.status()
        self.assertEqual(state["hooks"]["platform"]["failed"], 1)
        self.assertEqual(state["hooks"]["platform"]["completed"], 1)
        self.assertEqual(self.trace, ["failed", "sibling", "startup"])


if __name__ == "__main__":
    unittest.main()
