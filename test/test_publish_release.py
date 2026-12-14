import hashlib
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from publish_release import GitHub, PACKAGES, assemble, publish
from release_common import EDITIONS, package_filename, sha256_file
from release_inputs import ADDON_PATCH, load_manifest

COMMIT = "a" * 40
VERSION = "0.3.0-rc.1"
TAG = "v" + VERSION


class FakeGitHub:
    def __init__(self):
        self.state = None
        self.actions = []
        self.corrupt = False
        self.moved = False
        self.move_after_upload = False

    def tag_commit(self, tag):
        return "b" * 40 if self.moved else COMMIT

    def release(self, tag):
        return self.state

    def create_draft(self, tag, notes, prerelease):
        self.notes = Path(notes).read_text(encoding="utf-8")
        self.actions.append("create")
        self.state = {"draft": True, "prerelease": prerelease, "assets": []}

    def update_draft(self, tag, notes, prerelease):
        self.actions.append("update")

    def upload(self, tag, paths, clobber=True):
        self.actions.append("upload")
        existing = {asset["name"]: asset for asset in self.state["assets"]}
        uploaded_names = []
        for path in paths:
            if not clobber and path.name in existing:
                raise RuntimeError("Asset already exists: " + path.name)
            existing[path.name] = {
                "name": path.name, "size": path.stat().st_size,
                "state": "uploaded", "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            }
            uploaded_names.append(path.name)
        if self.corrupt and uploaded_names:
            existing[uploaded_names[0]]["sha256"] = "0" * 64
        self.state["assets"] = list(existing.values())
        if self.move_after_upload:
            self.moved = True

    def asset_sha256(self, tag, asset):
        return asset["sha256"]

    def publish(self, tag, prerelease):
        self.actions.append("publish")
        self.state.update(draft=False, prerelease=prerelease)


class DraftListingGitHub(FakeGitHub):
    """Model REST tag lookup hiding drafts while authenticated listings include them."""

    release = GitHub.release

    def get(self, route, missing=False):
        release = ({**self.state, "id": 42, "tag_name": TAG}
                   if self.state is not None else None)
        if route.startswith("releases/tags/"):
            return release if release and not release["draft"] else None
        if route == "releases?per_page=100&page=1":
            return [{"id": 42, "tag_name": TAG, "draft": True}] if release else []
        if route == "releases/42":
            return release
        raise AssertionError("Unexpected REST route: " + route)


class ReleaseLookupTest(unittest.TestCase):
    def setUp(self):
        token = mock.patch.dict("os.environ", {"GH_TOKEN": "test-token"})
        token.start()
        self.addCleanup(token.stop)
        self.github = GitHub("owner/repository")
        self.github.get = mock.Mock()

    def test_published_release_uses_the_tag_endpoint_only(self):
        release = {"id": 42, "tag_name": TAG, "draft": False, "assets": []}
        self.github.get.return_value = release
        self.assertIs(self.github.release(TAG), release)
        self.github.get.assert_called_once_with("releases/tags/" + TAG, missing=True)

    def test_draft_hidden_from_tag_endpoint_is_loaded_by_id(self):
        release = {"id": 42, "tag_name": TAG, "draft": True, "assets": [{"name": "asset"}]}
        self.github.get.side_effect = [None, [{"id": 42, "tag_name": TAG}], release]
        self.assertIs(self.github.release(TAG), release)
        self.assertEqual(self.github.get.call_args_list, [
            mock.call("releases/tags/" + TAG, missing=True),
            mock.call("releases?per_page=100&page=1"), mock.call("releases/42")])

    def test_draft_lookup_paginates_and_requires_an_exact_tag(self):
        unrelated = [{"id": i, "tag_name": TAG + ".other"} for i in range(100)]
        release = {"id": 101, "tag_name": TAG, "draft": True, "assets": []}
        self.github.get.side_effect = [None, unrelated, [{"id": 101, "tag_name": TAG}], release]
        self.assertIs(self.github.release(TAG), release)
        self.assertIn(mock.call("releases?per_page=100&page=2"), self.github.get.call_args_list)
        self.assertEqual(self.github.get.call_args, mock.call("releases/101"))

    def test_absent_release_returns_none_after_an_empty_listing(self):
        self.github.get.side_effect = [None, []]
        self.assertIsNone(self.github.release(TAG))
        self.assertEqual(self.github.get.call_count, 2)

    def test_permission_failure_is_not_treated_as_a_missing_release(self):
        self.github.get.side_effect = urllib.error.HTTPError("https://api.github.com", 403,
                                                            "Forbidden", {}, None)
        with self.assertRaises(urllib.error.HTTPError):
            self.github.release(TAG)
        self.assertEqual(self.github.get.call_count, 1)


class ReleasePublicationTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        manifest = load_manifest()
        for target, (arch, _) in PACKAGES.items():
            for edition in EDITIONS:
                package = self.directory / package_filename(target, VERSION, edition)
                package.write_bytes(f'fixture-{target}-{edition}'.encode())
                record = {"schema_version": 2, "version": VERSION, "tag": TAG,
                          "commit": COMMIT, "source_dirty": False, "platform": target, "arch": arch,
                          'edition': edition, 'addons': {},
                          "antigravity_version": manifest["antigravity_version"],
                          "electron_version": manifest["electron_version"],
                          "filename": package.name, "size": package.stat().st_size,
                          "sha256": hashlib.sha256(package.read_bytes()).hexdigest()}
                if edition == 'enhanced':
                    record['addons'] = {'agy-powertools': manifest['addons']['powertools_commit'],
                                        'agy-context-speed': manifest['addons']['context_speed_commit']}
                    record['powertools_version'] = manifest['addons']['powertools_version']
                    record['context_speed_patch_sha256'] = sha256_file(ADDON_PATCH)
                (self.directory / f"build-info-{target}-{edition}.json").write_text(json.dumps(record))

    def test_assembly_requires_both_editions_of_all_three_targets_and_hashes_every_asset(self):
        paths = assemble(self.directory, VERSION, TAG, COMMIT)
        self.assertEqual(len(paths), 8)
        info = json.loads((self.directory / "build-info.json").read_text())
        self.assertEqual({row["platform"] for row in info["artifacts"]}, {"linux", "macos", "windows"})
        self.assertEqual({(row['platform'], row['edition']) for row in info['artifacts']},
                         {(platform, edition) for platform in PACKAGES for edition in EDITIONS})
        checksums = (self.directory / "SHA256SUMS.txt").read_text().splitlines()
        self.assertEqual(len(checksums), 7)
        for line in checksums:
            digest, name = line.split("  ")
            self.assertEqual(digest, hashlib.sha256((self.directory / name).read_bytes()).hexdigest())

    def test_incomplete_build_has_no_publishable_manifest(self):
        (self.directory / "build-info-windows-basic.json").unlink()
        with self.assertRaises(FileNotFoundError):
            assemble(self.directory, VERSION, TAG, COMMIT)
        self.assertFalse((self.directory / "build-info.json").exists())

    def test_all_enhanced_records_missing_cannot_fall_back_to_a_basic_only_release(self):
        for path in self.directory.glob('build-info-*-enhanced.json'):
            path.unlink()
        with self.assertRaises(FileNotFoundError):
            assemble(self.directory, VERSION, TAG, COMMIT)
        self.assertFalse((self.directory / 'build-info.json').exists())

    def test_addon_commits_and_lab_patch_are_required_and_identical_across_platforms(self):
        path = self.directory / 'build-info-macos-enhanced.json'
        original = json.loads(path.read_text())
        for field, value in [('addons', {}), ('addons', {**original['addons'], 'agy-powertools': 'e' * 40}),
                             ('powertools_version', '0.0.0'),
                             ('context_speed_patch_sha256', '0' * 64), ('edition', 'basic')]:
            with self.subTest(field=field, value=value):
                record = {**original, field: value}
                path.write_text(json.dumps(record))
                with self.assertRaises(ValueError):
                    assemble(self.directory, VERSION, TAG, COMMIT)
        path.write_text(json.dumps(original))

    def test_corrupted_package_is_rejected(self):
        next(self.directory.glob("*.deb")).write_bytes(b"broken")
        with self.assertRaises(ValueError):
            assemble(self.directory, VERSION, TAG, COMMIT)

    def test_mixed_source_commits_are_rejected(self):
        record_file = self.directory / "build-info-macos-basic.json"
        value = json.loads(record_file.read_text())
        value["commit"] = "b" * 40
        record_file.write_text(json.dumps(value))
        with self.assertRaises(ValueError):
            assemble(self.directory, VERSION, TAG, COMMIT)

    def test_uncommitted_source_cannot_be_assembled_as_a_release(self):
        record_file = self.directory / "build-info-linux-basic.json"
        record = json.loads(record_file.read_text())
        record["source_dirty"] = True
        record_file.write_text(json.dumps(record))
        with self.assertRaises(ValueError):
            assemble(self.directory, VERSION, TAG, COMMIT)

    def test_success_publishes_only_after_the_eight_remote_assets_match(self):
        github = FakeGitHub()
        publish(self.directory, VERSION, TAG, COMMIT, github)
        self.assertFalse(github.state["draft"])
        self.assertTrue(github.state["prerelease"])
        self.assertEqual(len(github.state["assets"]), 8)
        self.assertEqual(github.actions, ["create", "upload", "publish"])

    def test_publish_finds_the_uploaded_draft_when_tag_lookup_returns_404(self):
        github = DraftListingGitHub()
        publish(self.directory, VERSION, TAG, COMMIT, github)
        self.assertFalse(github.state["draft"])
        self.assertEqual(github.actions, ["create", "upload", "publish"])

    def test_resume_finds_an_existing_draft_when_tag_lookup_returns_404(self):
        github = DraftListingGitHub()
        github.state = {"draft": True, "assets": []}
        publish(self.directory, VERSION, TAG, COMMIT, github)
        self.assertFalse(github.state["draft"])
        self.assertEqual(github.actions, ["update", "upload", "publish"])

    def test_upload_integrity_failure_leaves_a_draft(self):
        github = FakeGitHub()
        github.corrupt = True
        with self.assertRaises(RuntimeError):
            publish(self.directory, VERSION, TAG, COMMIT, github)
        self.assertTrue(github.state["draft"])
        self.assertNotIn("publish", github.actions)

    def test_moved_tag_before_build_upload_does_not_create_a_release(self):
        github = FakeGitHub()
        github.moved = True
        with self.assertRaises(RuntimeError):
            publish(self.directory, VERSION, TAG, COMMIT, github)
        self.assertIsNone(github.state)
        self.assertEqual(github.actions, [])

    def test_moved_tag_during_upload_keeps_release_private(self):
        github = FakeGitHub()
        github.move_after_upload = True
        with self.assertRaises(RuntimeError):
            publish(self.directory, VERSION, TAG, COMMIT, github)
        self.assertTrue(github.state["draft"])
        self.assertNotIn("publish", github.actions)

    def test_identical_published_release_is_read_only_on_rerun(self):
        github = FakeGitHub()
        publish(self.directory, VERSION, TAG, COMMIT, github)
        github.actions.clear()
        publish(self.directory, VERSION, TAG, COMMIT, github)
        self.assertEqual(github.actions, [])

    def test_different_published_release_is_not_overwritten(self):
        github = FakeGitHub()
        publish(self.directory, VERSION, TAG, COMMIT, github)
        github.state["assets"][0]["sha256"] = "0" * 64
        github.actions.clear()
        with self.assertRaises(RuntimeError):
            publish(self.directory, VERSION, TAG, COMMIT, github)
        self.assertEqual(github.actions, [])
        self.assertFalse(github.state["draft"])

    def test_unrelated_draft_assets_are_not_deleted(self):
        github = FakeGitHub()
        github.state = {"draft": True, "assets": [{"name": "someone-elses-file.txt"}]}
        with self.assertRaises(RuntimeError):
            publish(self.directory, VERSION, TAG, COMMIT, github)
        self.assertEqual(github.actions, [])

    def test_per_platform_assembly_requires_only_that_platform_and_hashes_its_assets(self):
        for target in ("windows", "macos"):
            for path in list(self.directory.glob(f"*{target}*")):
                path.unlink()
        paths = assemble(self.directory, VERSION, TAG, COMMIT, platform="linux")
        self.assertEqual(len(paths), 4)
        info = json.loads((self.directory / "build-info-linux.json").read_text())
        self.assertEqual(info["platform"], "linux")
        self.assertEqual({(row["platform"], row["edition"]) for row in info["artifacts"]},
                         {("linux", edition) for edition in EDITIONS})
        checksums = (self.directory / "SHA256SUMS-linux.txt").read_text().splitlines()
        self.assertEqual(len(checksums), 3)
        for line in checksums:
            digest, name = line.split("  ")
            self.assertEqual(digest, hashlib.sha256((self.directory / name).read_bytes()).hexdigest())
        (self.directory / "build-info-linux-enhanced.json").unlink()
        (self.directory / "build-info-linux.json").unlink()
        with self.assertRaises(FileNotFoundError):
            assemble(self.directory, VERSION, TAG, COMMIT, platform="linux")
        self.assertFalse((self.directory / "build-info-linux.json").exists())
        with self.assertRaises(ValueError):
            assemble(self.directory, VERSION, TAG, COMMIT, platform="solaris")

    def test_independent_platforms_publish_incrementally_to_the_same_release(self):
        github = FakeGitHub()
        publish(self.directory, VERSION, TAG, COMMIT, github, platform="linux", draft_wait_seconds=0)
        version = load_manifest()['addons']['powertools_version']
        self.assertIn(f'Agy Powertools {version}', github.notes)
        self.assertFalse(github.state["draft"])
        self.assertTrue(github.state["prerelease"])
        self.assertEqual(len(github.state["assets"]), 4)
        self.assertEqual(github.actions, ["create", "upload", "publish"])

        github.actions.clear()
        publish(self.directory, VERSION, TAG, COMMIT, github, platform="windows", draft_wait_seconds=0)
        self.assertFalse(github.state["draft"])
        self.assertEqual(len(github.state["assets"]), 8)
        self.assertEqual(github.actions, ["upload"])

        github.actions.clear()
        publish(self.directory, VERSION, TAG, COMMIT, github, platform="macos", draft_wait_seconds=0)
        self.assertEqual(len(github.state["assets"]), 12)
        self.assertEqual(github.actions, ["upload"])

        github.actions.clear()
        publish(self.directory, VERSION, TAG, COMMIT, github, platform="linux", draft_wait_seconds=0)
        self.assertEqual(github.actions, [])

    def test_per_platform_publish_refuses_to_overwrite_different_published_assets(self):
        github = FakeGitHub()
        publish(self.directory, VERSION, TAG, COMMIT, github, platform="linux", draft_wait_seconds=0)
        github.state["assets"][0]["sha256"] = "0" * 64
        github.actions.clear()
        with self.assertRaises(RuntimeError):
            publish(self.directory, VERSION, TAG, COMMIT, github, platform="linux", draft_wait_seconds=0)
        self.assertEqual(github.actions, [])
        # Another platform can still attach cleanly without touching Linux assets.
        publish(self.directory, VERSION, TAG, COMMIT, github, platform="windows", draft_wait_seconds=0)
        self.assertEqual(github.actions, ["upload"])
        self.assertEqual(len(github.state["assets"]), 8)

    def test_per_platform_publish_resumes_partial_attachment_without_overwriting_mismatches(self):
        github = FakeGitHub()
        publish(self.directory, VERSION, TAG, COMMIT, github, platform="linux", draft_wait_seconds=0)
        windows_basic = self.directory / package_filename("windows", VERSION, "basic")
        github.state["assets"].append({
            "name": windows_basic.name,
            "size": windows_basic.stat().st_size,
            "state": "uploaded",
            "sha256": hashlib.sha256(windows_basic.read_bytes()).hexdigest(),
        })
        github.actions.clear()
        publish(self.directory, VERSION, TAG, COMMIT, github, platform="windows", draft_wait_seconds=0)
        self.assertEqual(github.actions, ["upload"])
        self.assertEqual(len(github.state["assets"]), 8)

        macos_basic = self.directory / package_filename("macos", VERSION, "basic")
        github.state["assets"].append({
            "name": macos_basic.name,
            "size": macos_basic.stat().st_size,
            "state": "uploaded",
            "sha256": "0" * 64,
        })
        github.actions.clear()
        with self.assertRaises(RuntimeError):
            publish(self.directory, VERSION, TAG, COMMIT, github, platform="macos", draft_wait_seconds=0)
        self.assertEqual(github.actions, [])

    def test_per_platform_publish_recovers_from_concurrent_create_draft_race(self):
        class RacingGitHub(FakeGitHub):
            def __init__(self, linux_paths):
                super().__init__()
                self.linux_paths = linux_paths
                self.polls = 0

            def create_draft(self, tag, notes, prerelease):
                self.actions.append("create-race")
                # Simulate another platform creating the draft at the same instant.
                self.state = {"draft": True, "prerelease": prerelease, "assets": []}
                raise RuntimeError("already_exists")

            def release(self, tag):
                if self.state and self.state["draft"]:
                    self.polls += 1
                    if self.polls >= 2:
                        self.state["assets"] = [
                            {"name": p.name, "size": p.stat().st_size, "state": "uploaded",
                             "sha256": hashlib.sha256(p.read_bytes()).hexdigest()}
                            for p in self.linux_paths
                        ]
                        self.state["draft"] = False
                return self.state

        linux_paths = assemble(self.directory, VERSION, TAG, COMMIT, platform="linux")
        github = RacingGitHub(linux_paths)
        publish(self.directory, VERSION, TAG, COMMIT, github, platform="windows",
                draft_wait_seconds=1, poll_interval=0)
        self.assertFalse(github.state["draft"])
        self.assertEqual(github.actions, ["create-race", "upload"])
        self.assertEqual(len(github.state["assets"]), 8)

    def test_per_platform_publish_rejects_unrelated_or_other_platform_unpublished_draft(self):
        github = FakeGitHub()
        github.state = {"draft": True, "assets": [{"name": "someone-elses-file.txt"}]}
        with self.assertRaises(RuntimeError):
            publish(self.directory, VERSION, TAG, COMMIT, github, platform="windows", draft_wait_seconds=0)
        self.assertEqual(github.actions, [])

        linux_pkg = package_filename("linux", VERSION, "basic")
        github.state = {"draft": True, "assets": [{"name": linux_pkg, "size": 10, "state": "uploaded", "sha256": "a" * 64}]}
        with self.assertRaisesRegex(RuntimeError, "another platform"):
            publish(self.directory, VERSION, TAG, COMMIT, github, platform="windows", draft_wait_seconds=0)
        self.assertTrue(github.state["draft"])
        self.assertEqual(github.actions, [])

    def test_per_platform_publish_resumes_its_own_existing_draft(self):
        github = DraftListingGitHub()
        github.state = {"draft": True, "assets": []}
        publish(self.directory, VERSION, TAG, COMMIT, github, platform="linux", draft_wait_seconds=0)
        self.assertFalse(github.state["draft"])
        self.assertEqual(len(github.state["assets"]), 4)
        self.assertEqual(github.actions, ["update", "upload", "publish"])
