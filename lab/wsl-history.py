"""Switch a WSL distro's Lab history between its own and the original app's.

The in-distro counterpart of history-sync.cjs and history-projects.cjs: Windows cannot create
or read Linux symlinks in a distro, and the distro may have no Node.
Arguments: the mode, then the history directory names. Exit codes: 0 applied, 2 failed with
nothing changed, 3 failed and not fully undone.
"""

import json
import os
import shutil
import sys
import tempfile

HOME = os.path.expanduser("~")
LAB = os.path.join(HOME, ".agy-lab", "gemini")
ORIGINAL = os.path.join(HOME, ".gemini")


def move(source, target, undo):
    os.rename(source, target)
    undo.append(lambda: os.rename(target, source))


def linked_to(target, source):
    if not os.path.islink(target):
        return False
    link = os.path.join(os.path.dirname(target), os.readlink(target))
    return os.path.normpath(link) == os.path.normpath(source)


def project_files(directory):
    return sorted(
        entry.name for entry in os.scandir(directory)
        if entry.name.endswith(".json") and entry.is_file(follow_symlinks=False)
    )


def read_project(directory, name):
    location = os.path.join(directory, name)
    with open(location, encoding="utf-8") as stream:
        contents = stream.read()
    try:
        project = json.loads(contents)
    except ValueError:
        raise ValueError("项目文件不是有效的 JSON：" + location)
    if (not isinstance(project, dict) or project.get("id") != name[:-5]
            or not isinstance(project.get("name"), (str, type(None)))):
        raise ValueError("项目文件与原生项目格式不符：" + location)
    return project, contents


def name_key(project):
    return (project.get("name") or "").strip().lower()


def merge_projects(local, shared, undo):
    """Add the Lab's projects by ID; a colliding display name gets a numeric suffix."""
    existing = set(project_files(shared))
    incoming = [(name, *read_project(local, name)) for name in project_files(local) if name not in existing]
    if not incoming:
        return
    used = {name_key(read_project(shared, name)[0]) for name in existing}
    reserved = used | {name_key(project) for _, project, _ in incoming}
    staging = tempfile.mkdtemp(prefix=".agy-projects-", dir=shared)
    try:
        for name, project, contents in incoming:
            if name_key(project) and name_key(project) in used:
                base, suffix = project["name"].strip(), 2
                while "{} {}".format(base, suffix).lower() in reserved:
                    suffix += 1
                project["name"] = "{} {}".format(base, suffix)
                reserved.add(name_key(project))
                contents = json.dumps(project, ensure_ascii=False, indent=2) + "\n"
            used.add(name_key(project))
            pending, target = os.path.join(staging, name), os.path.join(shared, name)
            with open(pending, "w", encoding="utf-8") as stream:
                stream.write(contents)
            os.chmod(pending, 0o600)
            # The original app may watch this directory, so publish only complete records.
            if not os.path.lexists(target):
                os.rename(pending, target)
                undo.append(lambda target=target: os.unlink(target))
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def share(target, source, undo):
    os.makedirs(source, exist_ok=True)
    os.listdir(source)
    if linked_to(target, source):
        return
    backup = target + ".lab-local"
    if os.path.lexists(target):
        if os.path.lexists(backup):
            raise FileExistsError("无法保留 {}：{} 已存在。".format(target, backup))
        move(target, backup, undo)
    if os.path.basename(target) == "projects" and os.path.isdir(backup):
        merge_projects(backup, source, undo)
    os.makedirs(os.path.dirname(target), exist_ok=True)
    os.symlink(source, target)
    undo.append(lambda: os.unlink(target))


def separate(target, source, undo):
    backup = target + ".lab-local"
    if linked_to(target, source):
        link = os.readlink(target)
        os.unlink(target)
        undo.append(lambda: os.symlink(link, target))
    if os.path.lexists(backup) and not os.path.lexists(target):
        move(backup, target, undo)


def main(mode, names):
    apply = {"shared": share, "separate": separate}[mode]
    entries = [(os.path.join(LAB, "agy-lab", name), os.path.join(ORIGINAL, "antigravity", name)) for name in names]
    entries.append((os.path.join(LAB, "config", "projects"), os.path.join(ORIGINAL, "config", "projects")))
    undo = []
    try:
        for target, source in entries:
            apply(target, source, undo)
    except (OSError, ValueError) as error:
        failures = []
        for step in reversed(undo):
            try:
                step()
            except OSError as undo_error:
                failures.append(str(undo_error))
        message = str(error)
        if failures:
            message += " 回滚未完成：" + "; ".join(failures)
        # The distro's locale may not be UTF-8.
        sys.stderr.buffer.write(message.encode("utf-8", "replace"))
        return 3 if failures else 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2:]))
