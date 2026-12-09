# SPDX-License-Identifier: AGPL-3.0-or-later
"""Model-only startup cannot acquire or replace a platform identity by itself."""
import unittest

from native_runtime import NativeRuntime

MODEL_BOOT_PROTOCOL = "napatri-model-first-v1"

HELLO = {"kind":"hello", "protocol":"napatri-runtime-v1", "role":"fixture", "model":"configured"}
LEASE = "a" * 32


class ModelFirst(unittest.TestCase):
    def test_legacy_peers_still_need_an_account_but_new_model_peer_does_not_invent_one(self):
        self.assertIsNone(NativeRuntime.valid_descriptor({**HELLO,"account":""}))
        self.assertTrue(NativeRuntime.valid_descriptor({**HELLO,"account":"12345"}))
        supply = {**HELLO, "account":"", "modelBootProtocol":MODEL_BOOT_PROTOCOL}
        desc = NativeRuntime.valid_descriptor(supply)
        self.assertEqual((desc["account"],desc["owner"],desc["model"]),("","","configured"))
        self.assertIsNone(NativeRuntime.valid_descriptor({**supply,"owner":"12346"}))
        self.assertIsNone(NativeRuntime.valid_descriptor({**supply,"account":"not-an-account"}))

    def test_only_a_valid_platform_lease_can_pin_identity_without_touching_the_model(self):
        runtime = NativeRuntime.__new__(NativeRuntime)
        desc = NativeRuntime.valid_descriptor({**HELLO,"account":"","modelBootProtocol":MODEL_BOOT_PROTOCOL})
        runtime.descriptor = desc
        identity = {"account":"12345","owner":"12346"}
        self.assertTrue(runtime.accept_platform_state({"lease":None}))
        for frame in ({"lease":LEASE},{"lease":"bad","identity":identity},
                      {"lease":None,"identity":identity},{"lease":LEASE,"identity":{**identity,"model":"alternate"}},
                      {"lease":LEASE,"identity":{"account":"12345","owner":"12345"}}):
            self.assertFalse(runtime.accept_platform_state(frame))
            self.assertEqual(desc["account"],"")
        self.assertTrue(runtime.accept_platform_state({"lease":LEASE,"identity":identity}))
        self.assertEqual((desc["account"],desc["owner"],desc["model"]),("12345","12346","configured"))
        self.assertTrue(runtime.accept_platform_state({"lease":None}))
        self.assertFalse(runtime.accept_platform_state({"lease":LEASE,"identity":{"account":"12347","owner":"12346"}}))
        self.assertFalse(runtime.accept_platform_state({"lease":LEASE,"identity":{"account":"12345","owner":""}}))
        self.assertTrue(runtime.accept_platform_state({"lease":"b"*32,"identity":identity}))

    def test_old_fully_bound_peer_can_keep_using_the_original_lease_form(self):
        runtime = NativeRuntime.__new__(NativeRuntime)
        runtime.descriptor=NativeRuntime.valid_descriptor({**HELLO,"account":"12345"})
        self.assertTrue(runtime.accept_platform_state({"lease":LEASE}))
        self.assertFalse(runtime.accept_platform_state({"lease":LEASE,"identity":{"account":"12345","owner":"12346"}}))
