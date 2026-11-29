#!/usr/bin/env python3
"""Create the current-user Windows x64 installer with the pinned NSIS compiler."""

import argparse
from contextlib import contextmanager
import json
import ntpath
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import subprocess
import tempfile

from release_common import package_filename, parse_version, sha256_file


APP_ID = "com.local.agy-lab"
NSIS_VERSION = "3.13"
UPGRADE_FIXTURE_VERSION = "0.0.0-0"
UPGRADE_FIXTURE_OBSOLETE = "resources/upgrade-fixture/obsolete-owned.sentinel"
PROJECT_ROOT = Path(__file__).resolve().parent.parent
RESERVED = {"uninstall.exe", ".agy-lab-owner.json", ".agy-lab-owner.json.new",
            ".agy-lab-payload.json", ".agy-lab-maintenance.ps1"}

# This helper is embedded in the installer, rather than downloaded or executed
# from the source tree. All destructive operations use a validated inventory;
# neither installation nor removal recursively deletes a directory.
MAINTENANCE = r'''param(
    [Parameter(Mandatory = $true)][ValidateSet('Prepare', 'Commit', 'Uninstall')][string]$Action,
    [Parameter(Mandatory = $true)][string]$InstallDir,
    [string]$Manifest
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$appId = 'com.local.agy-lab'
$ownerName = '.agy-lab-owner.json'
$managedNames = @('.agy-lab-maintenance.ps1', '.agy-lab-payload.json', 'Uninstall.exe')
$log = $env:AGY_LAB_INSTALL_LOG
if (-not $log) { $log = Join-Path $env:TEMP 'AGY-Lab-install.log' }
$transcribing = $false

function FullPath([string]$Value) {
    return [IO.Path]::GetFullPath($Value).TrimEnd('\')
}
function Get-Sha256([string]$Path) {
    # A Windows PowerShell child can inherit a PowerShell 7 PSModulePath that
    # does not expose Get-FileHash. Hash the stream without a module dependency.
    $stream = [IO.File]::OpenRead($Path)
    try {
        $algorithm = [Security.Cryptography.SHA256]::Create()
        try {
            return [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
        } finally { $algorithm.Dispose() }
    } finally { $stream.Dispose() }
}
function Check-Path([string]$Relative) {
    if (-not $Relative -or [IO.Path]::IsPathRooted($Relative) -or $Relative.Contains('\')) {
        throw "Unsafe owned path: $Relative"
    }
    foreach ($part in $Relative.Split('/')) {
        if (-not $part -or $part -eq '.' -or $part -eq '..' -or $part -match '[\x00-\x1f<>:"|?*]' -or
            $part.EndsWith('.') -or $part.EndsWith(' ') -or
            $part -match '^(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)') {
            throw "Unsafe owned path: $Relative"
        }
    }
    $path = FullPath (Join-Path $InstallDir $Relative.Replace('/', '\'))
    if (-not $path.StartsWith($InstallDir + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "Owned path escapes installation: $Relative"
    }
    return $path
}
function Check-NoReparse([string]$Path) {
    $current = $Path
    while ($current) {
        if (Test-Path -LiteralPath $current) {
            $attributes = [IO.File]::GetAttributes($current)
            if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Refusing a reparse point: $current"
            }
        }
        $parent = [IO.Path]::GetDirectoryName($current)
        if ($parent -eq $current) { break }
        $current = $parent
    }
}
function Check-Tree([string]$Root) {
    Check-NoReparse $Root
    if (-not [IO.Directory]::Exists($Root)) { return }
    $pending = New-Object 'Collections.Generic.Stack[string]'
    $pending.Push($Root)
    while ($pending.Count) {
        foreach ($path in [IO.Directory]::EnumerateFileSystemEntries($pending.Pop())) {
            $attributes = [IO.File]::GetAttributes($path)
            if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Refusing a reparse point: $path"
            }
            if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) { $pending.Push($path) }
        }
    }
}
function Read-Inventory([string]$Path) {
    $data = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($data.schema -ne 1 -or $data.id -cne $appId -or $null -eq $data.files) {
        throw "Invalid installation inventory: $Path"
    }
    $seen = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in @($data.files)) {
        $null = Check-Path $entry.path
        if (-not $seen.Add($entry.path) -or $entry.sha256 -notmatch '^[0-9a-f]{64}$') {
            throw "Invalid installation inventory entry: $Path"
        }
    }
    return $data
}
function Read-Owner {
    $file = Join-Path $InstallDir $ownerName
    if (-not [IO.File]::Exists($file)) { throw 'Refusing to change a directory without AGY Lab ownership.' }
    $state = Read-Inventory $file
    if ((FullPath $state.installDir) -ine $InstallDir -or $state.shortcut -ine $shortcut) {
        throw 'Installation ownership does not match the current user and destination.'
    }
    foreach ($entry in @($state.files)) {
        $path = Check-Path $entry.path
        if ([IO.Directory]::Exists($path)) { throw "Owned file was replaced by a directory: $path" }
        if ([IO.File]::Exists($path) -and (Get-Sha256 $path) -ine $entry.sha256) {
            throw "Installed file was modified; preserve it before continuing: $path"
        }
    }
    if ([IO.File]::Exists($shortcut)) {
        # Windows can update link tracking metadata after a normal launch.
        # Check its effective target/arguments rather than unstable .lnk bytes.
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut($shortcut)
        try {
            if ((FullPath $link.TargetPath) -ine (Join-Path $InstallDir 'Antigravity Lab.exe') -or $link.Arguments) {
                throw 'The Start menu shortcut was replaced by another target.'
            }
        } finally {
            [Runtime.InteropServices.Marshal]::FinalReleaseComObject($link) | Out-Null
            [Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell) | Out-Null
        }
    }
    return $state
}
function Check-Registration([string]$Key, [string]$LocationName, [string]$Location) {
    $keyObject = $registry.OpenSubKey($Key)
    if ($null -eq $keyObject) { return }
    try {
        if ($keyObject.GetValue('AGYLabOwner') -cne $appId -or $keyObject.GetValue($LocationName) -ine $Location) {
            throw "Refusing to replace another registration: HKCU\$Key"
        }
    } finally { $keyObject.Dispose() }
}
function Remove-EmptyDirectories {
    $directories = New-Object 'Collections.Generic.List[string]'
    $pending = New-Object 'Collections.Generic.Stack[string]'
    $pending.Push($InstallDir)
    while ($pending.Count) {
        foreach ($path in [IO.Directory]::EnumerateDirectories($pending.Pop())) {
            $directories.Add($path)
            $pending.Push($path)
        }
    }
    foreach ($path in ($directories | Sort-Object Length -Descending)) {
        if ([IO.Directory]::GetFileSystemEntries($path).Length -eq 0) { [IO.Directory]::Delete($path) }
    }
}
function Set-ShortcutAppId {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgyShortcut {
    [StructLayout(LayoutKind.Sequential)] public struct Key { public Guid id; public uint pid; }
    [StructLayout(LayoutKind.Explicit, Size=24)] public struct Value {
        [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public IntPtr text;
    }
    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface Store {
        [PreserveSig] uint GetCount(out uint count); [PreserveSig] uint GetAt(uint index, out Key key);
        [PreserveSig] uint GetValue(ref Key key, out Value value);
        [PreserveSig] uint SetValue(ref Key key, ref Value value); [PreserveSig] uint Commit();
    }
    [DllImport("shell32.dll", CharSet=CharSet.Unicode, PreserveSig=false)]
    static extern void SHGetPropertyStoreFromParsingName(string path, IntPtr context, uint flags,
        ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out Store store);
    public static void Set(string path, string appId) {
        Guid iid = typeof(Store).GUID; Store store;
        SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, 2, ref iid, out store);
        var key = new Key { id = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
        var value = new Value { vt = 31, text = Marshal.StringToCoTaskMemUni(appId) };
        try {
            Marshal.ThrowExceptionForHR(unchecked((int)store.SetValue(ref key, ref value)));
            Marshal.ThrowExceptionForHR(unchecked((int)store.Commit()));
        } finally { Marshal.FreeCoTaskMem(value.text); Marshal.FinalReleaseComObject(store); }
    }
}
'@
    [AgyShortcut]::Set($shortcut, $appId)
}

try {
    $logParent = Split-Path -Parent $log
    if ($logParent) { $null = New-Item -ItemType Directory -Path $logParent -Force }
    $null = Start-Transcript -LiteralPath $log -Append
    $transcribing = $true
    if (-not [Environment]::Is64BitProcess) { throw 'AGY Lab maintenance requires native 64-bit Windows PowerShell.' }
    Write-Output ('Maintenance PowerShell: ' + $PSVersionTable.PSVersion.ToString() + '; process bitness: 64')
    $expected = FullPath (Join-Path $env:LOCALAPPDATA 'Programs\AGY Lab')
    $InstallDir = FullPath $InstallDir
    if ($InstallDir -ine $expected) { throw 'Only the current-user AGY Lab installation directory is supported.' }
    $shortcut = Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs\AGY Lab\Antigravity Lab.lnk'
    Check-Tree $InstallDir
    Check-NoReparse $shortcut
    $registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        [Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
    $uninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\com.local.agy-lab'
    $protocolKey = 'Software\Classes\agy-lab'
    Check-Registration $uninstallKey 'InstallLocation' $InstallDir
    Check-Registration $protocolKey 'AGYLabInstallLocation' $InstallDir
    # A native process can hold an executable/DLL open without a visible window.
    # Fail closed if the process inventory cannot be read; never terminate it.
    $running = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath.StartsWith($InstallDir + '\', [StringComparison]::OrdinalIgnoreCase) -and
        -not ($Action -eq 'Uninstall' -and $_.ExecutablePath -ieq (Join-Path $InstallDir 'Uninstall.exe'))
    })
    if ($running.Count) { throw 'AGY Lab is running. Exit AGY Lab and its language server before continuing.' }
    Write-Output "AGY Lab maintenance: $Action at $InstallDir"
    if ($Action -eq 'Prepare') {
        $incoming = Read-Inventory $Manifest
        $state = $null
        if (Test-Path -LiteralPath $InstallDir) {
            if (-not [IO.Directory]::Exists($InstallDir)) { throw 'Installation path is not a directory.' }
            $state = Read-Owner
        } elseif ([IO.File]::Exists($shortcut)) {
            throw 'Refusing to replace an existing Start menu shortcut without an owned installation.'
        }
        $owned = @{}
        if ($null -ne $state) { foreach ($entry in @($state.files)) { $owned[$entry.path] = $true } }
        $incomingPaths = @{}
        foreach ($entry in @($incoming.files)) {
            $path = Check-Path $entry.path
            Check-NoReparse $path
            $parent = Split-Path -Parent $path
            while ($parent.Length -gt $InstallDir.Length) {
                if ([IO.File]::Exists($parent)) { throw "An installation directory is occupied by a file: $parent" }
                $parent = Split-Path -Parent $parent
            }
            if ((Test-Path -LiteralPath $path) -and -not $owned.ContainsKey($entry.path)) {
                throw "Refusing to overwrite an unowned file: $path"
            }
            if ([IO.Directory]::Exists($path)) { throw "A payload file is occupied by a directory: $path" }
            $incomingPaths[$entry.path] = $true
        }
        # Remove only unchanged files recorded by the preceding installer and
        # absent in this payload. Unknown files are never claimed or deleted.
        if ($null -ne $state) {
            foreach ($entry in @($state.files)) {
                if (-not $incomingPaths.ContainsKey($entry.path) -and $managedNames -inotcontains $entry.path) {
                    $path = Check-Path $entry.path
                    if ([IO.File]::Exists($path)) { Remove-Item -LiteralPath $path -Force }
                }
            }
            Remove-EmptyDirectories
        }
    } elseif ($Action -eq 'Commit') {
        $incoming = Read-Inventory (Join-Path $InstallDir '.agy-lab-payload.json')
        foreach ($entry in @($incoming.files)) {
            $path = Check-Path $entry.path
            if (-not [IO.File]::Exists($path) -or
                (Get-Sha256 $path) -ine $entry.sha256) {
                throw "Installed payload verification failed: $path"
            }
        }
        Set-ShortcutAppId
        $files = @($incoming.files)
        foreach ($name in $managedNames) {
            $files += [pscustomobject]@{ path = $name; sha256 = (Get-Sha256 (Join-Path $InstallDir $name)) }
        }
        $state = [ordered]@{ schema = 1; id = $appId; version = $incoming.version; installDir = $InstallDir;
            files = $files; shortcut = $shortcut; shortcutSha256 = (Get-Sha256 $shortcut) }
        $temporary = Join-Path $InstallDir ($ownerName + '.new')
        $state | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $temporary -Encoding UTF8
        Move-Item -LiteralPath $temporary -Destination (Join-Path $InstallDir $ownerName) -Force
    } else {
        $state = Read-Owner
        foreach ($entry in @($state.files)) {
            if ($entry.path -ine 'Uninstall.exe') {
                $path = Check-Path $entry.path
                if ([IO.File]::Exists($path)) { Remove-Item -LiteralPath $path -Force }
            }
        }
        Remove-EmptyDirectories
    }
    Write-Output "AGY Lab maintenance completed: $Action"
    exit 0
} catch {
    Write-Output ('AGY Lab maintenance refused: ' + $_.Exception.Message)
    exit 1
} finally {
    if ($null -ne (Get-Variable registry -ErrorAction SilentlyContinue)) { $registry.Dispose() }
    if ($transcribing) { Stop-Transcript | Out-Null }
}
'''


def nsis_string(value):
    """Escape a literal compiled into an NSIS quoted string."""
    text = str(value)
    if any(ord(char) < 32 for char in text):
        raise ValueError("NSIS paths and values cannot contain control characters")
    return text.replace("$", "$$").replace('"', '$\\"')


def nsis_source(value):
    """Compile-time filesystem arguments do not expand runtime dollar escapes."""
    text = str(value)
    if any(ord(char) < 32 for char in text) or '${' in text or '$%' in text:
        raise ValueError("NSIS source paths cannot contain control characters or preprocessor tokens")
    return text.replace('"', '$\\"')


def payload_inventory(app):
    """Validate Windows path semantics before making a deterministic manifest."""
    app = Path(app)
    if app.is_symlink() or not app.is_dir():
        raise ValueError("Expected a real built Windows application directory")
    files = []
    seen = set()
    for directory, subdirectories, names in os.walk(app, followlinks=False):
        for name in sorted(subdirectories + names):
            path = Path(directory) / name
            relative = path.relative_to(app).as_posix()
            if path.is_symlink() or getattr(path.lstat(), "st_file_attributes", 0) & 0x400:
                raise ValueError(f"Payload contains a link or reparse point: {relative}")
            for part in path.relative_to(app).parts:
                if (not part or part in {".", ".."} or part.endswith((".", " "))
                        or re.search(r'[\x00-\x1f<>:"\\|?*]', part)
                        or re.match(r"(?i)^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)", part)):
                    raise ValueError(f"Unsafe Windows payload path: {relative}")
            folded = relative.casefold()
            if folded in seen:
                raise ValueError(f"Case-insensitive payload path collision: {relative}")
            seen.add(folded)
            if path.relative_to(app).parts[0].casefold() in RESERVED:
                raise ValueError(f"Payload collides with installer ownership files: {relative}")
            if path.is_file():
                files.append({"path": relative, "sha256": sha256_file(path)})
            elif not path.is_dir():
                raise ValueError(f"Unsupported payload file type: {relative}")
    required = {"Antigravity Lab.exe", "resources/app.asar", "resources/bin/language_server.exe"}
    if not required.issubset({entry["path"] for entry in files}):
        raise ValueError("Expected Antigravity Lab.exe, resources/app.asar and the Windows language server")
    return sorted(files, key=lambda entry: entry["path"].casefold())


def find_makensis(executable=None):
    candidate = executable or shutil.which("makensis") or shutil.which("makensis.exe")
    if not candidate:
        raise RuntimeError("NSIS 3.13 is required; pass --makensis or put makensis on PATH")
    compiler = Path(candidate).resolve(strict=True)
    prefix = "/" if os.name == "nt" else "-"
    result = subprocess.run([str(compiler), prefix + "VERSION"], check=True, capture_output=True, text=True)
    if result.stdout.strip() not in {"v" + NSIS_VERSION, NSIS_VERSION}:
        raise RuntimeError(f"Expected NSIS {NSIS_VERSION}, found {result.stdout.strip()!r}")
    return compiler


def _logical_drive_mask():
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetLogicalDrives.restype = wintypes.DWORD
    mask = kernel.GetLogicalDrives()
    if not mask:
        raise ctypes.WinError(ctypes.get_last_error())
    return mask


def _query_dos_device(drive):
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.QueryDosDeviceW.argtypes = (wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD)
    kernel.QueryDosDeviceW.restype = wintypes.DWORD
    buffer = ctypes.create_unicode_buffer(32768)
    if not kernel.QueryDosDeviceW(drive, buffer, len(buffer)):
        error = ctypes.get_last_error()
        if error in {2, 3, 15}:
            return None
        raise ctypes.WinError(error)
    return buffer.value


def _normalise_subst_target(target):
    if target is None:
        return None
    if target.startswith("\\??\\") or target.startswith("\\\\?\\"):
        target = target[4:]
    return ntpath.normcase(ntpath.normpath(target))


@contextmanager
def _temporary_subst(app):
    """Expose the verified payload through an owned short compiler-only path."""
    native_app = PureWindowsPath(app)
    if not native_app.is_absolute() or native_app.drive.startswith('\\\\'):
        raise ValueError("The Windows compiler source must be a local absolute directory")
    expected = _normalise_subst_target(str(native_app))
    subst = ntpath.join(os.environ.get('SystemRoot', r'C:\Windows'), 'System32', 'subst.exe')
    occupied = _logical_drive_mask()
    drive = None
    last_error = ''
    for ordinal in range(ord('Z'), ord('D') - 1, -1):
        if occupied & (1 << (ordinal - ord('A'))):
            continue
        candidate = chr(ordinal) + ':'
        result = subprocess.run([subst, candidate, str(native_app)], capture_output=True, text=True)
        if result.returncode == 0:
            drive = candidate
            break
        # SUBST refuses an already occupied drive; never delete one to retry.
        last_error = (result.stderr or result.stdout or '').strip()
    if drive is None:
        raise RuntimeError('Could not reserve a free temporary NSIS source drive' + (': ' + last_error if last_error else ''))
    try:
        if _normalise_subst_target(_query_dos_device(drive)) != expected:
            raise RuntimeError('The temporary NSIS source drive does not point to the verified payload')
        print(f'NSIS compiler source: temporary {drive} mapping to the verified payload', flush=True)
        yield PureWindowsPath(drive + '\\')
    finally:
        target = _query_dos_device(drive)
        if target is None:
            # Another process has already removed our mapping. Do not recreate it.
            pass
        elif _normalise_subst_target(target) == expected:
            subprocess.run([subst, drive, '/D'], check=True, capture_output=True, text=True)
            print(f'Removed temporary NSIS source mapping {drive}', flush=True)
        else:
            raise RuntimeError(f'Refusing to remove {drive}: its mapping no longer belongs to this packaging operation')


@contextmanager
def _compiler_source_root(app):
    if os.name == 'nt':
        with _temporary_subst(app) as source:
            yield source
    else:
        yield app


def package_windows(app: Path, version: str, output: Path, makensis: Path | None = None, edition='basic') -> Path:
    if edition not in ('basic', 'enhanced'):
        raise ValueError('edition must be basic or enhanced')
    info = parse_version(version)
    app = Path(app)
    files = payload_inventory(app)
    app = app.resolve(strict=True)
    output = Path(output).resolve()
    if output == app or output.is_relative_to(app):
        raise ValueError("Installer output must be outside the application payload")
    output.mkdir(parents=True, exist_ok=True)
    destination = output / package_filename('windows', info['version'], edition)
    if destination.exists():
        raise FileExistsError(f"Installer output already exists: {destination}")
    compiler = find_makensis(makensis)
    with tempfile.TemporaryDirectory(prefix=".agy-nsis-", dir=output) as temporary, _compiler_source_root(app) as source_root:
        scratch = Path(temporary)
        manifest = scratch / "payload.json"
        manifest.write_text(json.dumps({"schema": 1, "id": APP_ID, "version": info["version"],
                                        "edition": edition, "files": files}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        helper = scratch / "maintenance.ps1"
        helper.write_text(MAINTENANCE, encoding="utf-8-sig")
        payload = scratch / "payload.nsh"
        lines = []
        current = None
        for entry in files:
            path = source_root / entry["path"]
            relative_parent = Path(entry["path"]).parent
            parent = "" if relative_parent == Path(".") else "\\" + str(relative_parent).replace("/", "\\")
            if parent != current:
                lines.append(f'SetOutPath "$INSTDIR{nsis_string(parent)}"')
                current = parent
            lines.append(f'File "/oname={nsis_string(path.name)}" "{nsis_source(path)}"')
        payload.write_text("\n".join(lines) + "\n", encoding="utf-8-sig")
        compiled = scratch / destination.name
        definitions = {"APP_VERSION": info["version"], "WINDOWS_VERSION": info["windows"], "SETUP_OUTPUT": compiled,
                       "PAYLOAD_INCLUDE": payload, "PAYLOAD_MANIFEST": manifest, "MAINTENANCE_SCRIPT": helper}
        prelude = "\n".join(f'!define {key} "{nsis_source(value)}"' for key, value in definitions.items())
        script = scratch / "windows.nsi"
        script.write_text(prelude + "\n" + (PROJECT_ROOT / "packaging/windows.nsi").read_text(encoding="utf-8"), encoding="utf-8-sig")
        prefix = "/" if os.name == "nt" else "-"
        subprocess.run([str(compiler), prefix + "NOCONFIG", prefix + "V3", prefix + "WX", str(script)], check=True)
        if not compiled.is_file() or compiled.stat().st_size < 2 or compiled.read_bytes()[:2] != b"MZ":
            raise RuntimeError("NSIS did not produce a Windows installer")
        if payload_inventory(app) != files:
            raise RuntimeError("Application payload changed while packaging")
        with compiled.open("rb") as source, destination.open("xb") as target:
            shutil.copyfileobj(source, target)
    return destination


def create_upgrade_fixture(output: Path, makensis: Path | None = None) -> Path:
    """Compile a synthetic old payload for installer upgrade acceptance only.

    Its MZ-prefixed files are intentionally not runnable applications. The
    verifier installs this fixture without launching it, then replaces it with
    the real release and checks that its obsolete owned file was removed.
    """
    output = Path(output).resolve()
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".agy-upgrade-fixture-", dir=output) as temporary:
        app = Path(temporary) / "app"
        for relative, contents in {
            "Antigravity Lab.exe": b"MZ: synthetic upgrade fixture; never execute this file.\r\n",
            "resources/app.asar": b"Synthetic old application archive for installer acceptance.\n",
            "resources/bin/language_server.exe": b"MZ: synthetic language server; never execute this file.\r\n",
            UPGRADE_FIXTURE_OBSOLETE: b"Only the synthetic old installer owns this obsolete file.\n",
        }.items():
            path = app / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(contents)
        return package_windows(app, UPGRADE_FIXTURE_VERSION, output, makensis)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path)
    parser.add_argument("--version")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--makensis", type=Path)
    parser.add_argument("--edition", choices=("basic", "enhanced"), default="basic")
    parser.add_argument("--upgrade-fixture", action="store_true", help="compile a synthetic old installer for CI upgrade acceptance; never launch its dummy payload")
    args = parser.parse_args()
    if args.upgrade_fixture:
        if args.app is not None or args.version is not None:
            parser.error("--upgrade-fixture cannot be combined with --app or --version")
        print(create_upgrade_fixture(args.output, args.makensis))
    else:
        if args.app is None or args.version is None:
            parser.error("--app and --version are required unless --upgrade-fixture is used")
        print(package_windows(args.app, args.version, args.output, args.makensis, args.edition))


if __name__ == "__main__":
    main()
