import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import platform_linux  # noqa: E402
import platform_windows  # noqa: E402
from bundle_source_check import read_asar_version  # noqa: E402


def asar_with_package(version, **entry_overrides):
    prefix_file = b"other archive data"
    package = json.dumps({"version": version}).encode("utf-8")
    entry = {"offset": str(len(prefix_file)), "size": len(package), **entry_overrides}
    header = json.dumps({"files": {"package.json": entry}}).encode("utf-8")
    padding = b"\0" * (-len(header) % 4)
    header_payload_len = 4 + len(header) + len(padding)
    preamble = struct.pack("<IIII", 4, 4 + header_payload_len, header_payload_len, len(header))
    return preamble + header + padding + prefix_file + package


class SourceArchiveDiagnosticsTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.source = Path(temporary.name)
        (self.source / "antigravity").touch()
        self.archive = self.source / "resources" / "app.asar"
        self.archive.parent.mkdir()

    def test_reports_supported_unlisted_and_corrupt_without_accepting_any(self):
        for platform, identify, registered_versions in (
            ("Windows", platform_windows.identify_source_version, platform_windows.WINDOWS_INPUT_SHA256),
            ("Linux", platform_linux.identify_source_version, platform_linux.LINUX_APP_SHA256),
        ):
            for contents, expected_hint in (
                (asar_with_package("2.38.0"), "自报版本为 2.38.0（未经校验），但文件与该版本登记的官方原件不一致"),
                (asar_with_package("9.8.7"), "自报版本为 9.8.7（未经校验），不在此安装器的支持列表中"),
                (asar_with_package("2.38.0")[:-5], "无法读取安装版本"),
            ):
                with self.subTest(platform=platform, hint=expected_hint):
                    self.archive.write_bytes(contents)
                    english = rf"app\.asar does not match a supported official {platform} x64 SHA-256"
                    with self.assertRaisesRegex(RuntimeError, english) as failed:
                        identify(self.source)
                    error = str(failed.exception)
                    self.assertIn(expected_hint, error)
                    self.assertIn("此安装器支持的原版版本：" + "、".join(registered_versions), error)
                    self.assertIn("不要删除用户数据", error)

    def test_only_returns_simple_version_strings_from_packed_root_metadata(self):
        self.archive.write_bytes(asar_with_package("2.38.0"))
        self.assertEqual(read_asar_version(self.archive), "2.38.0")
        for contents in (
            asar_with_package("2.38.0", unpacked=True),
            asar_with_package("2.38.0", link="elsewhere/package.json"),
            asar_with_package("2.38.0", offset="9999999999999999"),
            asar_with_package("2.38.0", size=2**32 - 1),
            asar_with_package({"2.38.0": "not a string"}),
            asar_with_package("2.38.0\nINJECTED\x1b[31m"),
            asar_with_package("2.38.0\u202e"),
        ):
            with self.subTest(contents=contents):
                self.archive.write_bytes(contents)
                self.assertIsNone(read_asar_version(self.archive))
