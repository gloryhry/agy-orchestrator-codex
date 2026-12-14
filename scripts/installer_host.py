"""Determine the target of the native build tools, including emulated hosts."""

import platform
import subprocess


def _windows_native_machine():
    import ctypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    probe = getattr(kernel, "IsWow64Process2", None)
    if probe is None:
        return None
    kernel.GetCurrentProcess.restype = ctypes.c_void_p
    machine_pointer = ctypes.POINTER(ctypes.c_ushort)
    probe.argtypes = [ctypes.c_void_p, machine_pointer, machine_pointer]
    probe.restype = ctypes.c_int
    process_machine, native_machine = ctypes.c_ushort(), ctypes.c_ushort()
    if not probe(kernel.GetCurrentProcess(), ctypes.byref(process_machine), ctypes.byref(native_machine)):
        raise ctypes.WinError(ctypes.get_last_error())
    return {0x8664: "x64", 0xAA64: "arm64"}.get(native_machine.value)


def native_architecture(system):
    if system == "Windows":
        native = _windows_native_machine()
        if native is not None:
            return native
    machine = platform.machine().lower()
    if system == "Darwin" and machine == "x86_64":
        translated = subprocess.run(
            ["/usr/sbin/sysctl", "-in", "sysctl.proc_translated"],
            capture_output=True, text=True,
        )
        if translated.returncode == 0 and translated.stdout.strip() == "1":
            return "arm64"
    return {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(machine)
