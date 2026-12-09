# SPDX-License-Identifier: AGPL-3.0-or-later
"""Exercise the existing page service and handler lifetime without a second host."""
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import jwt
from aiohttp import web
from native_views import LOCAL_OPERATOR, NativePluginViews


class ViewLifetime(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix='sdk-view-lease-')
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        page = self.root / 'views' / 'fixture'
        page.mkdir(parents=True)
        (page / 'index.html').write_text('<!doctype html><html><title>Original view</title></html>', encoding='utf-8')
        self.plugin = SimpleNamespace(plugin_id='fixture/view', name='fixture', root_dir_name='fixture',
                                      reserved=False, activated=True, star_cls=object(), module=object(),
                                      views=[], i18n={}, display_name='Fixture')
        self.stars = [self.plugin]
        self.apis = []
        self.context = SimpleNamespace(get_all_stars=lambda:self.stars,registered_web_apis=self.apis)
        lifecycle = SimpleNamespace(plugin_manager=SimpleNamespace(context=self.context),astrbot_config={},star_context=self.context)
        self.views = NativePluginViews(lifecycle)
        self.views.service.get_plugin_root_dir = lambda _plugin:self.root

    async def open(self):
        reply = await self.views.entry(SimpleNamespace(query={'id':'fixture/view','view':'fixture'}))
        self.assertEqual(reply.status,200)
        return json.loads(reply.text)

    async def test_original_assets_and_independent_leases_die_with_the_registration(self):
        first = await self.open()
        second = await self.open()
        self.assertNotEqual(first['session'],second['session'])
        token = first['session']
        claims, plugin = self.views.claims(token)
        self.assertIs(plugin,self.plugin)
        self.assertEqual(claims['username'], LOCAL_OPERATOR)
        doc = await self.views.asset(SimpleNamespace(query={},match_info={'token':token,'plugin':'fixture','view':'fixture'}))
        self.assertEqual(doc.status,200)
        self.assertIn(b'Original view',doc.body)
        sdk = await self.views.sdk(SimpleNamespace(query={'asset_token':token}))
        self.assertEqual(sdk.status,200)
        self.plugin.star_cls = object()
        for entry in (first,second):
            with self.assertRaises(web.HTTPForbidden):
                self.views.claims(entry['session'])
        replacement = await self.open()
        self.assertIs(self.views.claims(replacement['session'])[1],self.plugin)
        foreign = jwt.decode(replacement['session'],self.views.jwt_secret,algorithms=['HS256'])
        foreign['username']='operator-supplied'
        with self.assertRaises(web.HTTPUnauthorized):
            self.views.claims(jwt.encode(foreign,self.views.jwt_secret,algorithm='HS256'))

    async def test_replaced_handler_during_body_read_is_not_invoked(self):
        token = (await self.open())['session']
        before,after = AsyncMock(),AsyncMock()
        self.apis.append(('/fixture/action',before,['POST'],'fixture action'))

        async def read_body(_req):
            self.apis[0] = ('/fixture/action',after,['POST'],'fixture action')
            return b'{}'

        with (patch('native_views.plugin_id_for_callback',return_value=self.plugin.plugin_id),
              patch.object(self.views,'read_body',side_effect=read_body)):
            with self.assertRaises(web.HTTPForbidden):
                await self.views.api(SimpleNamespace(method='POST',match_info={'token':token,'endpoint':'action'}))
        before.assert_not_called()
        after.assert_not_called()

    async def test_original_termination_revokes_before_another_view_can_open(self):
        token = (await self.open())['session']
        with self.views.retiring_plugin(self.plugin):
            with self.assertRaises(web.HTTPForbidden):
                self.views.claims(token)
            denied = await self.views.entry(SimpleNamespace(query={'id':'fixture/view','view':'fixture'}))
            self.assertEqual(denied.status,404)
        self.assertIs(self.views.claims((await self.open())['session'])[1],self.plugin)
        with self.assertRaises(web.HTTPForbidden):
            self.views.claims(token)

    async def test_same_name_and_id_cannot_adopt_an_existing_view(self):
        token = (await self.open())['session']
        self.stars[:] = [SimpleNamespace(**vars(self.plugin))]
        with self.assertRaises(web.HTTPForbidden):
            self.views.claims(token)
