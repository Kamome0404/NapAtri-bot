# SPDX-License-Identifier: AGPL-3.0-or-later
"""Live wait protocol with an unlisted SDK registration, not a QQ simulator."""
import asyncio
import json
import unittest
from contextlib import nullcontext
from types import SimpleNamespace
from unittest.mock import AsyncMock

from astrbot.core.star.star_handler import EventType
from native_wait_hooks import NativeTextWindow, WAIT, REQUEST


def request(body):
    return SimpleNamespace(json=AsyncMock(return_value=body))


def member(mid, *, peer="12701", group="12702"):
    return {"lease": "1" * 32, "waitScope": f"{int(mid):032x}", "packet": {
        "message_id": mid, "message_type": "group", "self_id": "12700", "user_id": peer, "group_id": group,
        "message": [{"type": "text", "data": {"text": f"text {mid}"}}],
    }}


class Event:
    def __init__(self, raw):
        self.raw = raw
        self.unified_msg_origin = "onebot:GroupMessage:" + raw["group_id"]
        self.message_obj = SimpleNamespace(message_id=raw["message_id"])
        self.role = "member"
        self.extra = {}

    def get_self_id(self): return self.raw["self_id"]
    def get_sender_id(self): return self.raw["user_id"]
    def get_group_id(self): return self.raw["group_id"]
    def get_message_type(self): return self.raw["message_type"]
    def get_platform_name(self): return "aiocqhttp"
    def get_extra(self): return self.extra
    def set_extra(self, key, value): self.extra[key] = value
    def is_stopped(self): return False
    def get_result(self): return None


class LiveWaitTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.socket = object()
        self.lease = "1" * 32
        self.nonce = "2" * 32
        self.opened = asyncio.Event()
        self.closed = asyncio.Event()
        self.ordered = []
        self.probe = AsyncMock(return_value=True)

        async def native(envelope, _kind):
            return Event(envelope["packet"])

        runtime = SimpleNamespace(onebot=SimpleNamespace(socket=self.socket,
            platform_is_ready=lambda s, lease: s is self.socket and lease == self.lease,
            plain_event=native), ingress=SimpleNamespace(retention_current=self.probe),
            descriptor={"account": "12700", "model": "test"},
            plain_request=SimpleNamespace(message_scope=lambda e:nullcontext({}),
                take_snapshot=lambda rows:tuple((h,p,p.star_cls) for h,p in rows)))
        self.window = NativeTextWindow(runtime)
        owner = SimpleNamespace(name="unlisted_community_registration", plugin_id="fixture/unlisted", star_cls=object())
        hooks = {kind: (SimpleNamespace(event_type=kind), owner) for kind in (WAIT, REQUEST, EventType.AdapterMessageEvent)}
        self.window.hooks = lambda _config, kind, *_: [hooks[kind]] if kind in hooks else []

        async def call(slot, event, *args, **_):
            phase = slot[0].event_type
            mid = event.message_obj.message_id
            self.ordered.append((phase, mid))
            if phase is WAIT:
                self.opened.set()
                await self.closed.wait()
            elif phase is EventType.AdapterMessageEvent and mid != "20001":
                self.closed.set()
            elif phase is REQUEST:
                args[0].system_prompt = "final admitted batch"
            return True

        self.window.call = call

    async def open(self):
        task = asyncio.create_task(self.window.prepare(request({"nonce": self.nonce, "members": [member("20001")], "liveFollowups": True})))
        self.addAsyncCleanup(self.finish_task, task)
        await asyncio.wait_for(self.opened.wait(), timeout=1)
        return task

    @staticmethod
    async def finish_task(task):
        if not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def follow(self, source, position=1):
        return await self.window.append(request({"nonce": self.nonce,"lease": self.lease,"position": position,"member": source}))

    async def test_wait_accepts_fresh_same_source_once_and_names_the_final_members(self):
        task = await self.open()
        self.assertEqual((await self.follow(member("20002",peer="12703"))).status,409)
        self.assertEqual((await self.follow(member("20002",group="12703"))).status,409)
        self.assertEqual((await self.follow(member("20002"),position=2)).status,409)
        self.assertEqual(self.probe.await_count,1)
        joined = await self.follow(member("20002"))
        self.assertEqual(json.loads(joined.text),{"ok":True,"id":"20002","position":1})
        self.assertEqual((await self.follow(member("20002"))).status,409)
        result = json.loads((await asyncio.wait_for(task,1)).text)
        self.assertEqual(result["state"],"ready")
        self.assertEqual(result["memberIds"],["20001","20002"])
        self.assertEqual(result["patch"]["system"],"final admitted batch")
        self.assertIn((EventType.AdapterMessageEvent,"20002"),self.ordered)
        self.assertEqual(self.window.live_appended,1)
        self.assertFalse(self.window.cohorts)
        self.window.drop_ticket(result["ticket"])

    async def test_cancel_does_not_leave_a_window_or_replay_the_old_wait(self):
        task=await self.open()
        answer=await self.window.cancel(request({"nonce":self.nonce,"lease":self.lease}))
        self.assertEqual(json.loads(answer.text)["state"],"closed")
        self.assertEqual(json.loads((await asyncio.wait_for(task,1)).text)["state"],"closed")
        self.assertEqual((await self.follow(member("20005"))).status,409)
        self.assertFalse(self.window.cohorts)
        self.assertFalse(self.window.results)


if __name__ == "__main__":
    unittest.main()
