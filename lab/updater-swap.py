#!/usr/bin/env python3
"""Detached cross-platform atomic swap and rollback helper for AGY Lab updates."""

import argparse
import ctypes
import errno
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path


EXIT_TIMEOUT_SECONDS = 25.0
RENAME_TIMEOUT_SECONDS = 20.0
POLL_INTERVAL_SECONDS = 0.2


def pid_running(pid):
    if not isinstance(pid, int) or pid <= 1 or pid == os.getpid():
        return False
    if sys.platform == "win32":
        SYNCHRONIZE = 0x00100000
        WAIT_TIMEOUT = 0x00000102
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(handle, 0) == WAIT_TIMEOUT
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def wait_for_pids(pids, timeout=EXIT_TIMEOUT_SECONDS):
    deadline = time.monotonic() + timeout
    watched = [pid for pid in pids if isinstance(pid, int) and pid > 1 and pid != os.getpid()]
    while time.monotonic() < deadline:
        if not any(pid_running(pid) for pid in watched):
            return True
        time.sleep(POLL_INTERVAL_SECONDS)
    return not any(pid_running(pid) for pid in watched)


def rename_with_retry(source, destination, timeout=RENAME_TIMEOUT_SECONDS):
    deadline = time.monotonic() + timeout
    last_error = None
    while True:
        try:
            os.rename(source, destination)
            return
        except OSError as error:
            last_error = error
            retryable = error.errno in {errno.EACCES, errno.EPERM, errno.EBUSY} or (
                sys.platform == "win32" and getattr(error, "winerror", None) in {5, 32, 33, 183}
            )
            if not retryable or time.monotonic() >= deadline:
                raise last_error
            time.sleep(POLL_INTERVAL_SECONDS)


def write_result(result_file, payload):
    path = Path(result_file)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def relaunch_app(relaunch_target, platform_name):
    if not relaunch_target:
        return
    if platform_name == "darwin":
        time.sleep(0.3)
        subprocess.Popen(["open", "-n", str(relaunch_target)], start_new_session=True,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return
    if platform_name == "win32":
        flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        subprocess.Popen([str(relaunch_target)], creationflags=flags, close_fds=True,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return
    subprocess.Popen([str(relaunch_target)], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def validate_paths(target, staged, backup):
    if not os.path.lexists(target):
        raise RuntimeError(f"当前安装目录不存在：{target}")
    if not os.path.lexists(staged):
        raise RuntimeError(f"更新暂存目录不存在：{staged}")
    if target == staged or target in staged.parents or staged in target.parents:
        raise RuntimeError("更新暂存目录与目标目录不能重叠。")
    if os.path.lexists(backup):
        raise RuntimeError(f"备份路径已存在：{backup}")


def execute_swap(plan, *, relaunch_fn=relaunch_app, exit_timeout=EXIT_TIMEOUT_SECONDS,
                 rename_timeout=RENAME_TIMEOUT_SECONDS):
    target = Path(plan["target"]).resolve()
    staged = Path(plan["staged"]).resolve()
    backup = Path(plan["backup"]).resolve()
    staging_root = Path(plan["stagingRoot"]).resolve() if plan.get("stagingRoot") else None
    result_file = Path(plan["resultFile"]).resolve()
    platform_name = plan.get("platform") or sys.platform
    relaunch = plan.get("relaunch")
    pids = plan.get("pids") or []
    base_result = {
        "fromVersion": plan.get("fromVersion"),
        "toVersion": plan.get("toVersion"),
        "target": str(target),
        "backup": str(backup),
        "stagingRoot": str(staging_root) if staging_root else None,
        "finishedAt": int(time.time()),
    }

    try:
        validate_paths(target, staged, backup)
    except Exception as error:
        write_result(result_file, {**base_result, "status": "failed", "rolledBack": False, "error": str(error)})
        return 1

    if not wait_for_pids(pids, timeout=exit_timeout):
        write_result(result_file, {
            **base_result,
            "status": "failed",
            "rolledBack": False,
            "error": "等待旧版进程退出超时，已保留原安装。",
        })
        return 1

    moved_old = False
    try:
        rename_with_retry(target, backup, timeout=rename_timeout)
        moved_old = True
        rename_with_retry(staged, target, timeout=rename_timeout)
    except Exception as error:
        rolled_back = False
        rollback_error = None
        if moved_old and os.path.lexists(backup) and not os.path.lexists(target):
            try:
                rename_with_retry(backup, target, timeout=rename_timeout)
                rolled_back = True
            except Exception as undo_error:
                rollback_error = str(undo_error)
        message = str(error)
        if rollback_error:
            message += f"；自动回滚失败：{rollback_error}（备份位于 {backup}）"
        write_result(result_file, {
            **base_result,
            "status": "rolled_back" if rolled_back else "failed",
            "rolledBack": rolled_back,
            "error": message,
        })
        if (rolled_back or not moved_old) and plan.get("relaunchOnFailure") and relaunch:
            try:
                relaunch_fn(relaunch, platform_name)
            except OSError:
                pass
        return 1

    if staging_root and staging_root.exists() and staging_root != target and target not in staging_root.parents:
        shutil.rmtree(staging_root, ignore_errors=True)

    write_result(result_file, {**base_result, "status": "succeeded", "rolledBack": False})
    if relaunch:
        try:
            relaunch_fn(relaunch, platform_name)
        except OSError as error:
            write_result(result_file, {
                **base_result,
                "status": "succeeded",
                "rolledBack": False,
                "relaunchError": str(error),
            })
    return 0


def main():
    parser = argparse.ArgumentParser(description="Swap staged AGY Lab update into place.")
    parser.add_argument("--plan", type=Path, required=True, help="Path to swap-plan.json")
    args = parser.parse_args()
    plan = json.loads(args.plan.read_text(encoding="utf-8"))
    sys.exit(execute_swap(plan))


if __name__ == "__main__":
    main()
