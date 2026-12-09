# SPDX-License-Identifier: AGPL-3.0-or-later
import json
import unittest
from copy import deepcopy
from types import SimpleNamespace

from astrbot.core.provider.manager import ProviderManager
from astrbot.core.provider.provider import EmbeddingProvider
from astrbot.core.provider.entities import ProviderType
from native_provider_services import ProviderConfigError, check_host_config, configured_model_status, preserve_default_chat


class ModelServicePolicy(unittest.TestCase):
    def test_existing_provider_sources_enable_without_mutating_or_exporting_config(self):
        config={'platform':[], 'provider_sources':[{'id':'local-fixture','enable':True}], 'provider':[
            {'id':'owned-embedding','provider_source_id':'local-fixture','type':'ollama_embedding','key':['sample-key-not-for-report']},
            {'id':'stopped','enable':False}, {'id':'native-agent-runner','enable':True,'provider_type':'agent_runner'},
        ]}
        original=deepcopy(config)
        declarations=check_host_config(config)
        summary=configured_model_status(declarations,SimpleNamespace(inst_map={}))
        self.assertEqual(config,original)
        self.assertEqual((summary['configured'],summary['loaded'],summary['disabled'],summary['unavailable'],summary['separateAgentRunners']),
                         (3,0,1,1,1))
        rendered=json.dumps(summary)
        for private_value in ('owned-embedding','sample-key-not-for-report','local-fixture','native-agent-runner'):
            self.assertNotIn(private_value,rendered)
        self.assertFalse(summary['externalCallsVerified'])

    def test_cannot_start_a_second_platform_or_shadow_the_main_chat_service(self):
        for config in ({'platform':[{'enable':True}]}, {'provider':[{'id':'napatri-chat','enable':False}]},
                       {'provider':[{'id':'repeat','enable':False},{'id':'repeat','enable':True}]},
                       {'provider':[{'id':'not-boolean','enable':'false'}]},
                       {'provider_sources':[{'id':'x'},{'id':'x'}]}):
            with self.assertRaises(ProviderConfigError): check_host_config(config)

    def test_unspecified_sdk_chat_stays_napatri_but_explicit_native_selection_survives(self):
        existing=object();main=object()
        selection={}
        manager=SimpleNamespace(provider_insts=[existing,main],inst_map={'native-extra':existing,'napatri-chat':main},
                                acm=SimpleNamespace(get_conf=lambda _:selection))
        preserve_default_chat(manager,main)
        preserve_default_chat(manager,main)
        self.assertEqual(manager.provider_insts,[main,existing])
        self.assertIs(ProviderManager._resolve_using_provider(manager,ProviderType.CHAT_COMPLETION,None),main)
        selection['agent']={'runtime':'astrbot','config':{'model':{'provider_id':'native-extra'}}}
        self.assertIs(ProviderManager._resolve_using_provider(manager,ProviderType.CHAT_COMPLETION,None),existing)


class NativeRegistration(unittest.IsolatedAsyncioTestCase):
    async def test_original_sdk_loader_instantiates_real_embedding_type_without_a_cloud_call(self):
        config={'platform':[], 'provider_settings':{}, 'provider':[
            {'id':'fixture-embedding','enable':True,'type':'ollama_embedding','provider_type':'embedding'},
        ]}
        before=deepcopy(config)
        declarations=check_host_config(config)
        manager=ProviderManager(SimpleNamespace(confs={'default':config}), object(), SimpleNamespace(default_persona=None))
        await manager.load_provider(config['provider'][0])
        inst=await manager.get_provider_by_id('fixture-embedding')
        self.assertIsInstance(inst,EmbeddingProvider)
        self.assertIsNone(inst.client)  # no network request, no mock service started
        self.assertEqual(configured_model_status(declarations,manager)['loadedByType'],{'embedding':1})
        self.assertEqual(config,before)
