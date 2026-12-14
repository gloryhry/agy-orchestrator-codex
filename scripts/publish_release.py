#!/usr/bin/env python3
"""Assemble verified native assets; publish only with the explicit --publish flag."""

import argparse
from datetime import datetime, timezone
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from release_common import EDITIONS, PACKAGES, PROJECT_ROOT, package_filename, parse_version, sha256_file
from release_inputs import ADDON_PATCH, load_manifest, resolve_addon_revisions, validate_addon_revisions


def platform_asset_names(version, target):
    if target not in PACKAGES:
        raise ValueError(f"Unsupported release platform: {target}")
    parsed = parse_version(version)["version"]
    return (
        {package_filename(target, parsed, edition) for edition in EDITIONS}
        | {f"build-info-{target}.json", f"SHA256SUMS-{target}.txt"}
    )


def all_known_asset_names(version):
    names = {"build-info.json", "SHA256SUMS.txt"}
    for target in PACKAGES:
        names.update(platform_asset_names(version, target))
    return names


def assemble(directory, version, tag, commit, platform=None):
    values = parse_version(version)
    if tag is not None and tag != "v" + values["version"]:
        raise ValueError("Tag and release version differ")
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("A full Git commit SHA is required")
    if platform is not None and platform not in PACKAGES:
        raise ValueError(f"Unsupported release platform: {platform}")
    directory = Path(directory).resolve(strict=True)
    manifest = load_manifest()
    targets = (platform,) if platform is not None else tuple(PACKAGES)
    records, packages = [], []
    for target, edition in ((target, edition) for target in targets for edition in EDITIONS):
        arch = PACKAGES[target][0]
        record_file = directory / f"build-info-{target}-{edition}.json"
        if record_file.is_symlink():
            raise ValueError("Build records must be regular files")
        record = json.loads(record_file.read_text(encoding="utf-8"))
        expected = {"schema_version": 2, "version": values["version"], "tag": tag,
                    "commit": commit, "source_dirty": False, "platform": target, "arch": arch,
                    "antigravity_version": manifest["antigravity_version"],
                    "electron_version": manifest["electron_version"],
                    "edition": edition, "filename": package_filename(target, values['version'], edition)}
        if any(record.get(key) != value for key, value in expected.items()):
            raise ValueError(f"{target}/{edition} build provenance does not match the release")
        if edition == 'enhanced':
            revisions = validate_addon_revisions(record.get('addons'))
            if revisions != resolve_addon_revisions(manifest):
                raise ValueError('Enhanced addon commits do not match the release manifest')
            if record.get('powertools_version') != manifest['addons']['powertools_version']:
                raise ValueError('Enhanced Powertools version does not match the release manifest')
            if record.get('context_speed_patch_sha256') != sha256_file(ADDON_PATCH):
                raise ValueError('Context & Speed Lab patch does not match the release')
        elif record.get('addons') != {} or 'powertools_version' in record:
            raise ValueError('Basic packages must not contain addon provenance')
        package = directory / expected["filename"]
        if (package.is_symlink() or not package.is_file()
                or type(record.get("size")) is not int or record["size"] <= 0
                or package.stat().st_size != record["size"]
                or not re.fullmatch(r"[0-9a-f]{64}", str(record.get("sha256", "")))
                or sha256_file(package) != record["sha256"]):
            raise ValueError(f"{target} package is missing or has an invalid size/checksum")
        records.append(record)
        packages.append(package)
    info = {"schema_version": 2, "version": values["version"], "tag": tag, "commit": commit,
            "antigravity_version": manifest["antigravity_version"],
            "electron_version": manifest["electron_version"], "artifacts": records}
    if platform is not None:
        info["platform"] = platform
        info_file = directory / f"build-info-{platform}.json"
        checksums = directory / f"SHA256SUMS-{platform}.txt"
    else:
        info_file = directory / "build-info.json"
        checksums = directory / "SHA256SUMS.txt"
    info_file.write_text(json.dumps(info, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
                         encoding="utf-8", newline="\n")
    checksums.write_text("".join(f"{sha256_file(path)}  {path.name}\n"
                                 for path in sorted(packages + [info_file])),
                         encoding="utf-8", newline="\n")
    return packages + [info_file, checksums]


class GitHub:
    """Small boundary around authenticated REST reads and the official gh CLI."""

    def __init__(self, repository):
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository or ""):
            raise ValueError("Expected a GitHub owner/repository")
        self.repository = repository
        self.token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
        if not self.token:
            raise RuntimeError("GH_TOKEN is required for publication")
        self.api = os.environ.get("GITHUB_API_URL", "https://api.github.com").rstrip("/")

    def get(self, route, missing=False):
        request = urllib.request.Request(
            f"{self.api}/repos/{self.repository}/{route}",
            headers={"Authorization": "Bearer " + self.token,
                     "Accept": "application/vnd.github+json", "User-Agent": "agy-lab-release"})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if missing and error.code == 404:
                return None
            raise

    def run(self, *args):
        env = {**os.environ, "GH_TOKEN": self.token}
        subprocess.run(["gh", "release", *map(str, args), "--repo", self.repository],
                       env=env, check=True)

    def tag_commit(self, tag):
        value = self.get("git/ref/tags/" + urllib.parse.quote(tag, safe=""))["object"]
        for _ in range(8):
            if value["type"] == "commit":
                return value["sha"]
            if value["type"] != "tag":
                break
            value = self.get("git/tags/" + value["sha"])["object"]
        raise RuntimeError("Tag does not resolve to a commit")

    def release(self, tag):
        release = self.get("releases/tags/" + urllib.parse.quote(tag, safe=""), missing=True)
        if release is not None:
            return release
        # The tag endpoint only returns published releases. Authenticated release
        # listings also include drafts, which must remain recoverable after upload.
        page = 1
        while True:
            releases = self.get(f"releases?per_page=100&page={page}")
            for release in releases:
                if release.get("tag_name") == tag:
                    return self.get(f"releases/{release['id']}")
            if len(releases) < 100:
                return None
            page += 1

    def create_draft(self, tag, notes, prerelease):
        args = ["create", tag, "--verify-tag", "--draft", "--title", tag, "--notes-file", notes]
        if prerelease:
            args.append("--prerelease")
        self.run(*args)

    def update_draft(self, tag, notes, prerelease):
        self.run("edit", tag, "--draft=true", "--title", tag, "--notes-file", notes,
                 "--prerelease=" + str(prerelease).lower())

    def upload(self, tag, paths, clobber=True):
        args = ["upload", tag, *paths]
        if clobber:
            args.append("--clobber")
        self.run(*args)

    def asset_sha256(self, tag, asset):
        digest = asset.get("digest") or ""
        if re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
            return digest[7:]
        with tempfile.TemporaryDirectory(prefix="agy-release-verify-") as temporary:
            self.run("download", tag, "--pattern", asset["name"], "--dir", temporary)
            return sha256_file(Path(temporary) / asset["name"])

    def publish(self, tag, prerelease):
        self.run("edit", tag, "--draft=false", "--prerelease=" + str(prerelease).lower())


def verify_assets(github, tag, remote, paths, *, exact=True):
    assets = remote.get("assets", [])
    expected = {path.name: path for path in paths}
    if exact:
        matched = assets
        if (len(matched) != len(expected)
                or {asset.get("name") for asset in matched} != set(expected)):
            raise RuntimeError("Remote release has missing, duplicated or unexpected assets")
    else:
        matched = [asset for asset in assets if asset.get("name") in expected]
        if (len(matched) != len(expected)
                or {asset.get("name") for asset in matched} != set(expected)):
            raise RuntimeError("Remote release has missing or duplicated assets")
    for asset in matched:
        path = expected[asset["name"]]
        if (asset.get("state") != "uploaded" or asset.get("size") != path.stat().st_size
                or github.asset_sha256(tag, asset) != sha256_file(path)):
            raise RuntimeError("Remote release asset checksum differs: " + path.name)


def _draft_is_fresh(remote, max_age_seconds=120):
    created = remote.get("created_at")
    if not isinstance(created, str) or not created:
        return False
    try:
        timestamp = datetime.fromisoformat(created.replace("Z", "+00:00"))
    except ValueError:
        return False
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - timestamp).total_seconds() < max_age_seconds


def _write_release_notes(directory, values, commit, manifest, platform=None):
    notes = Path(directory) / "release-notes.md"
    if platform is None:
        provenance = (
            'Validate the downloaded package against SHA256SUMS.txt; build-info.json records the exact provenance.\n'
        )
        delivery = ''
    else:
        provenance = (
            'Validate each platform package against its SHA256SUMS-<platform>.txt '
            '(SHA256SUMS-linux.txt, SHA256SUMS-windows.txt, or SHA256SUMS-macos.txt); '
            'build-info-<platform>.json records the exact provenance.\n'
        )
        delivery = (
            'Linux, Windows, and macOS packages are built, verified, and attached to this release independently; '
            'remaining platforms appear automatically once their CI jobs finish.\n\n'
        )
    notes.write_text(
        f'# AGY Lab {values["version"]}\n\n'
        f'Commit: {commit}\n\n'
        f'Based on Antigravity {manifest["antigravity_version"]} and Electron {manifest["electron_version"]}.\n\n'
        f'{delivery}'
        'Basic packages keep the current AGY Lab UI. Enhanced packages add '
        f'Agy Powertools {manifest["addons"]["powertools_version"]} with Chinese localization and the Context & Speed usage panel; both editions replace each other and share the same data directory.\n\n'
        '- Windows x64: run the setup EXE; installation is per user. The installer is not certificate-signed.\n'
        f'- Ubuntu 22.04 / 24.04 / 26.04 amd64: choose one DEB; for basic use `sudo apt install ./agy-lab-{values["version"]}-linux-amd64.deb`. '
        f'To switch to enhanced at the same version use `sudo apt install --reinstall ./agy-lab-{values["version"]}-enhanced-linux-amd64.deb`; '
        'use the basic filename with `--reinstall` to switch back.\n'
        '- macOS Apple Silicon: drag the application from the DMG to Applications. Ad-hoc signed; not notarized.\n\n'
        'Upgrades and uninstallers preserve user settings, sessions and credentials. '
        'Exit Lab before upgrading. Review the OS publisher/Gatekeeper prompts before opening.\n\n'
        'The enhanced panel is enabled on first startup without opening automatically. '
        'Later user disable settings and edited plugin files are retained. Switching back to basic leaves the deployed panel and its settings in place. '
        'Panel costs are equivalent API estimates, not subscription bills.\n\n'
        f'{provenance}'
        'CI validates packaging and unauthenticated startup; real-account sign-in is not claimed by this release.\n',
        encoding="utf-8",
        newline="\n",
    )
    return notes


def _finalize_draft(github, tag, commit, values, paths, *, exact):
    github.upload(tag, paths)
    remote = github.release(tag)
    if not remote or not remote["draft"]:
        raise RuntimeError("Expected a draft release before publication")
    verify_assets(github, tag, remote, paths, exact=exact)
    if github.tag_commit(tag) != commit:
        raise RuntimeError("Remote tag moved during upload; release remains a draft")
    github.publish(tag, values["prerelease"])
    remote = github.release(tag)
    if not remote or remote["draft"]:
        raise RuntimeError("Release did not become public")
    verify_assets(github, tag, remote, paths, exact=exact)


def _attach_to_published(github, tag, commit, platform, remote, paths):
    expected = {path.name: path for path in paths}
    existing = [asset for asset in remote.get("assets", []) if asset.get("name") in expected]
    existing_names = {asset.get("name") for asset in existing}
    if len(existing) != len(existing_names):
        raise RuntimeError(f"Remote release has duplicated assets for {platform}")
    for asset in existing:
        path = expected[asset["name"]]
        if (asset.get("state") != "uploaded" or asset.get("size") != path.stat().st_size
                or github.asset_sha256(tag, asset) != sha256_file(path)):
            raise RuntimeError("Remote release asset checksum differs: " + path.name)
    missing = [path for path in paths if path.name not in existing_names]
    if not missing:
        print(f"Published release already contains matching {platform} assets; no assets were changed")
        return
    if github.tag_commit(tag) != commit:
        raise RuntimeError("Remote tag moved or does not point to the built commit")
    github.upload(tag, missing, clobber=False)
    remote = github.release(tag)
    if not remote or remote["draft"]:
        raise RuntimeError("Expected published release after attaching assets")
    verify_assets(github, tag, remote, paths, exact=False)
    if github.tag_commit(tag) != commit:
        raise RuntimeError("Remote tag moved during upload")
    print(f"Attached verified {platform} assets to published release {tag}")


def publish(directory, version, tag, commit, github, platform=None, *,
            draft_wait_seconds=300, poll_interval=5):
    values = parse_version(version)
    if not tag:
        raise ValueError("Publishing requires an existing v-prefixed tag")
    paths = assemble(directory, values["version"], tag, commit, platform=platform)
    if github.tag_commit(tag) != commit:
        raise RuntimeError("Remote tag moved or does not point to the built commit")
    manifest = load_manifest()
    if platform is None:
        remote = github.release(tag)
        if remote and not remote["draft"]:
            verify_assets(github, tag, remote, paths)
            print("Published release already matches; no assets were changed")
            return
        if remote and any(asset.get("name") not in {path.name for path in paths}
                          for asset in remote.get("assets", [])):
            raise RuntimeError("Existing draft has unrelated assets; nothing was changed")
        notes = _write_release_notes(directory, values, commit, manifest)
        if remote:
            github.update_draft(tag, notes, values["prerelease"])
        else:
            github.create_draft(tag, notes, values["prerelease"])
        _finalize_draft(github, tag, commit, values, paths, exact=True)
        print("Published verified release " + tag)
        return

    expected_names = {path.name for path in paths}
    known_names = all_known_asset_names(values["version"])
    other_valid_names = known_names - expected_names
    remote = github.release(tag)
    raced = False
    if remote is None:
        notes = _write_release_notes(directory, values, commit, manifest, platform=platform)
        try:
            github.create_draft(tag, notes, values["prerelease"])
        except (subprocess.CalledProcessError, RuntimeError):
            remote = github.release(tag)
            if remote is None and poll_interval > 0:
                time.sleep(min(2, poll_interval))
                remote = github.release(tag)
            if remote is None:
                raise
            raced = True
        else:
            _finalize_draft(github, tag, commit, values, paths, exact=False)
            print(f"Published verified {platform} release {tag}")
            return

    def check_unrelated(release):
        if any(asset.get("name") not in known_names for asset in release.get("assets", [])):
            raise RuntimeError("Existing draft has unrelated assets; nothing was changed")

    if remote["draft"]:
        check_unrelated(remote)
        other_present = [asset for asset in remote.get("assets", []) if asset.get("name") in other_valid_names]
        if (raced or other_present or _draft_is_fresh(remote)) and draft_wait_seconds > 0:
            deadline = time.monotonic() + draft_wait_seconds
            while remote and remote["draft"]:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(poll_interval, remaining))
                remote = github.release(tag)
                if remote and remote["draft"]:
                    check_unrelated(remote)
        if remote is None:
            raise RuntimeError("Release draft disappeared before publication")

    if not remote["draft"]:
        _attach_to_published(github, tag, commit, platform, remote, paths)
        return

    check_unrelated(remote)
    if any(asset.get("name") in other_valid_names for asset in remote.get("assets", [])):
        raise RuntimeError("Existing draft contains assets from another platform and was not published")
    notes = _write_release_notes(directory, values, commit, manifest, platform=platform)
    github.update_draft(tag, notes, values["prerelease"])
    _finalize_draft(github, tag, commit, values, paths, exact=False)
    print(f"Published verified {platform} release {tag}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--tag")
    parser.add_argument("--platform", choices=sorted(PACKAGES))
    parser.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY"))
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    try:
        if args.publish:
            publish(args.directory, args.version, args.tag, args.commit,
                    GitHub(args.repository), platform=args.platform)
        else:
            for path in assemble(args.directory, args.version, args.tag, args.commit,
                                 platform=args.platform):
                print(path)
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
