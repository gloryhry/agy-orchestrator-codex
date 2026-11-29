import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from publish_release import PACKAGES, assemble, publish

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
        self.actions.append("create")
        self.state = {"draft": True, "prerelease": prerelease, "assets": []}

    def update_draft(self, tag, notes, prerelease):
        self.actions.append("update")

    def upload(self, tag, paths):
        self.actions.append("upload")
        self.state["assets"] = [{"name": path.name, "size": path.stat().st_size,
                                  "state": "uploaded", "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
                                 for path in paths]
        if self.corrupt:
            self.state["assets"][0]["sha256"] = "0" * 64
        if self.move_after_upload:
            self.moved = True

    def asset_sha256(self, tag, asset):
        return asset["sha256"]

    def publish(self, tag, prerelease):
        self.actions.append("publish")
        self.state.update(draft=False, prerelease=prerelease)


class ReleasePublicationTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        for target, (arch, suffix) in PACKAGES.items():
            package = self.directory / f"agy-lab-{VERSION}-{suffix}"
            package.write_bytes(b"fixture-" + target.encode())
            record = {"schema_version": 1, "version": VERSION, "tag": TAG,
                      "commit": COMMIT, "source_dirty": False, "platform": target, "arch": arch,
                      "antigravity_version": "2.36.0", "electron_version": "44.9.1",
                      "filename": package.name, "size": package.stat().st_size,
                      "sha256": hashlib.sha256(package.read_bytes()).hexdigest()}
            (self.directory / f"build-info-{target}.json").write_text(json.dumps(record))

    def test_assembly_requires_all_three_targets_and_hashes_every_asset(self):
        paths = assemble(self.directory, VERSION, TAG, COMMIT)
        self.assertEqual(len(paths), 5)
        info = json.loads((self.directory / "build-info.json").read_text())
        self.assertEqual({row["platform"] for row in info["artifacts"]}, {"linux", "macos", "windows"})
        checksums = (self.directory / "SHA256SUMS.txt").read_text().splitlines()
        self.assertEqual(len(checksums), 4)
        for line in checksums:
            digest, name = line.split("  ")
            self.assertEqual(digest, hashlib.sha256((self.directory / name).read_bytes()).hexdigest())

    def test_incomplete_build_has_no_publishable_manifest(self):
        (self.directory / "build-info-windows.json").unlink()
        with self.assertRaises(FileNotFoundError):
            assemble(self.directory, VERSION, TAG, COMMIT)
        self.assertFalse((self.directory / "build-info.json").exists())

    def test_corrupted_package_is_rejected(self):
        next(self.directory.glob("*.deb")).write_bytes(b"broken")
        with self.assertRaises(ValueError):
            assemble(self.directory, VERSION, TAG, COMMIT)

    def test_mixed_source_commits_are_rejected(self):
        record_file = self.directory / "build-info-macos.json"
        value = json.loads(record_file.read_text())
        value["commit"] = "b" * 40
        record_file.write_text(json.dumps(value))
        with self.assertRaises(ValueError):
            assemble(self.directory, VERSION, TAG, COMMIT)

    def test_uncommitted_source_cannot_be_assembled_as_a_release(self):
        record_file = self.directory / "build-info-linux.json"
        record = json.loads(record_file.read_text())
        record["source_dirty"] = True
        record_file.write_text(json.dumps(record))
        with self.assertRaises(ValueError):
            assemble(self.directory, VERSION, TAG, COMMIT)

    def test_success_publishes_only_after_the_five_remote_assets_match(self):
        github = FakeGitHub()
        publish(self.directory, VERSION, TAG, COMMIT, github)
        self.assertFalse(github.state["draft"])
        self.assertTrue(github.state["prerelease"])
        self.assertEqual(len(github.state["assets"]), 5)
        self.assertEqual(github.actions, ["create", "upload", "publish"])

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
