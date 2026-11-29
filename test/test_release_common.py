import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from release_common import PACKAGES, package_filename, parse_version


class ReleaseVersionTest(unittest.TestCase):
    def test_six_unique_filenames_preserve_the_basic_download_names(self):
        names = []
        for target, (_, suffix) in PACKAGES.items():
            self.assertEqual(package_filename(target, 'v1.2.3'), 'agy-lab-1.2.3-' + suffix)
            self.assertEqual(package_filename(target, '1.2.3', 'enhanced'), 'agy-lab-1.2.3-enhanced-' + suffix)
            names.extend(package_filename(target, '1.2.3', edition) for edition in ('basic', 'enhanced'))
        self.assertEqual(len(set(names)), 6)
        with self.assertRaises(ValueError):
            package_filename('linux', '1.2.3', 'unknown')

    def test_stable_native_package_versions(self):
        self.assertEqual(parse_version("v1.2.3"), {
            "version": "1.2.3", "core": "1.2.3", "windows": "1.2.3.0",
            "debian": "1.2.3", "prerelease": False,
        })

    def test_prerelease_and_build_metadata(self):
        value = parse_version("2.4.0-rc.2+build.7")
        self.assertEqual(value["version"], "2.4.0-rc.2+build.7")
        self.assertEqual(value["debian"], "2.4.0~rc.2+build.7")
        self.assertEqual(value["windows"], "2.4.0.0")
        self.assertEqual(value["core"], "2.4.0")
        self.assertTrue(value["prerelease"])

    def test_build_metadata_does_not_make_a_prerelease(self):
        self.assertFalse(parse_version("1.0.0+build.1")["prerelease"])

    def test_invalid_versions_fail_before_becoming_package_paths(self):
        for value in ["v", "latest", "1.2", "01.2.3", "1.2.3-01", "1.2.3-",
                      "1.2.3+", "1.2.3/other", "1.2.3\n", "1.2.3;echo bad",
                      "1.2.3-rc..1", "1.2.3+build..1", "65536.0.0"]:
            with self.subTest(version=value), self.assertRaises(ValueError):
                parse_version(value)


if __name__ == "__main__":
    unittest.main()
