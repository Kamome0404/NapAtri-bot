# SPDX-License-Identifier: AGPL-3.0-or-later
"""Standard-library regressions for the original command attachment boundary."""
import base64
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from command_attachment import AttachmentError, CommandAttachmentScope


class AttachmentScopeTests(unittest.TestCase):
    def setUp(self):
        # Fixtures only; never use the live plugin data or system temp drive.
        fixture = TemporaryDirectory(prefix=".attachment-test-", dir=Path(__file__).resolve().parent)
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name).resolve()
        self.scope = CommandAttachmentScope(self.root, "test_plugin", "test_package")

    def artifact(self, location, content=b"sample attachment"):
        p = self.root / location
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content)
        return p

    def test_own_data_and_package_assets(self):
        file = self.artifact("data/plugin_data/test_plugin/子目录/小文件.txt", b"ABC\n")
        packed, name = self.scope.prepare(file.as_uri())
        self.assertEqual(name, "小文件.txt")
        self.assertEqual(base64.b64decode(packed[9:]), b"ABC\n")
        packed_asset, renamed = self.scope.prepare(str(self.artifact("data/plugins/test_package/assets/a.txt")), name="角色说明.txt")
        self.assertTrue(packed_asset.startswith("base64://"))
        self.assertEqual(renamed, "角色说明.txt")
        with self.assertRaises(AttachmentError):
            self.scope.prepare(str(file), max_bytes=3)
        with self.assertRaises(AttachmentError):
            self.scope.prepare(str(file), name="../错误.txt")

    def test_no_wider_read_and_exact_event_temp(self):
        for loc in ("data/config/credential.txt", "data/plugin_data/other_plugin/private.txt"):
            other = self.artifact(loc)
            with self.assertRaises(AttachmentError):
                self.scope.prepare(str(other), exact_temp_files=(other,))
        temp = self.artifact("data/temp/event-generated.txt")
        with self.assertRaises(AttachmentError):
            self.scope.prepare(str(temp))
        self.assertTrue(self.scope.prepare(str(temp), exact_temp_files=(temp,))[0].startswith("base64://"))
        for invalid in ("https://example.invalid/asset", "file://server/share/asset.txt", str(temp) + ":stream"):
            with self.assertRaises(AttachmentError):
                self.scope.prepare(invalid)

    def test_hard_links_do_not_open_another_file(self):
        other = self.artifact("data/config/outside.txt")
        link = self.root / "data" / "plugin_data" / "test_plugin" / "alias.txt"
        link.parent.mkdir(parents=True)
        try:
            os.link(other, link)
        except OSError as error:
            # The current portable release drive is exFAT (WinError 1/50).
            if getattr(error, "winerror", None) in (1, 50):
                self.skipTest("target filesystem cannot construct hard-link fixtures")
            raise
        with self.assertRaises(AttachmentError):
            self.scope.prepare(str(link))

    def test_opened_object_link_count_is_checked(self):
        file = self.artifact("data/plugin_data/test_plugin/fixture.txt")
        fstat = os.fstat

        def shared(fd):
            fields = list(fstat(fd))
            fields[3] = 2  # st_nlink
            return os.stat_result(fields)

        with patch("command_attachment.os.fstat", side_effect=shared), self.assertRaises(AttachmentError):
            self.scope.prepare(str(file))

    def test_in_memory_bytes_and_portable_name(self):
        self.assertEqual(self.scope.prepare("base64://T0s=", name="说明.txt"), ("base64://T0s=", "说明.txt"))
        for data in ("base64://", "base64://****", "base64://T0s=*"):
            with self.assertRaises(AttachmentError):
                self.scope.prepare(data)
        with self.assertRaises(AttachmentError):
            self.scope.prepare("base64://T0s=", max_bytes=1)
        with self.assertRaises(AttachmentError):
            self.scope.prepare("base64://T0s=", name="NUL.txt")


if __name__ == "__main__":
    unittest.main()
