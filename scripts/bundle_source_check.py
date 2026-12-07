"""Read source package metadata for diagnostics only, never for verification."""

import json
import os
import re
import struct


MAX_ASAR_HEADER = 8 * 1024 * 1024
MAX_PACKAGE_JSON = 256 * 1024


def read_asar_version(archive):
    """Read only the ASAR header and packed root package.json, without extraction."""
    try:
        with archive.open("rb") as stream:
            archive_size = os.fstat(stream.fileno()).st_size
            # The ASAR starts with a size pickle, then a pickle containing the JSON header.
            size_payload, header_size, header_payload, json_size = struct.unpack("<IIII", stream.read(16))
            if (
                size_payload != 4
                or not 8 < header_size <= min(MAX_ASAR_HEADER, archive_size - 8)
                or header_payload != header_size - 4
                or header_payload != 4 + ((json_size + 3) & ~3)
            ):
                return None
            header_data = stream.read(json_size)
            if len(header_data) != json_size:
                return None
            header = json.loads(header_data.decode("utf-8"))
            if not isinstance(header, dict) or not isinstance(header.get("files"), dict):
                return None
            entry = header["files"].get("package.json")
            if (
                not isinstance(entry, dict)
                or entry.get("unpacked", False) is not False
                or "link" in entry
                or "files" in entry
            ):
                return None
            offset, size = entry.get("offset"), entry.get("size")
            if not isinstance(offset, str) or not re.fullmatch(r"[0-9]{1,16}", offset):
                return None
            start = 8 + header_size + int(offset)
            if type(size) is not int or not 0 < size <= min(MAX_PACKAGE_JSON, archive_size - start):
                return None
            stream.seek(start)
            package_data = stream.read(size)
            if len(package_data) != size:
                return None
            package = json.loads(package_data.decode("utf-8"))
    except (OSError, ValueError, RecursionError, struct.error):
        return None
    version = package.get("version") if isinstance(package, dict) else None
    if isinstance(version, str) and re.fullmatch(r"[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}", version):
        return version
    return None


def source_asar_hash_hint(archive, registered_versions, digest):
    version = read_asar_version(archive)
    if version is None:
        detail = "无法读取安装版本。可能是原版文件被补丁修改或损坏、版本未适配，或 Lab 安装器较旧。"
    elif version in registered_versions:
        detail = f"安装文件自报版本为 {version}（未经校验），但文件与该版本登记的官方原件不一致，可能曾应用汉化或代理补丁，也可能是更新不完整。"
    else:
        detail = (
            f"安装文件自报版本为 {version}（未经校验），不在此安装器的支持列表中。"
            "可查看是否已有适配该版本的新版 Lab 安装器。"
        )
    return (
        f"检测文件：{str(archive)!r}；SHA-256 前缀：{digest[:12]}。\n"
        f"{detail} 此安装器支持的原版版本：{'、'.join(sorted(registered_versions))}。\n"
        + source_component_hash_hint()
    )


def source_component_hash_hint():
    return "请从官方渠道重新下载受支持的原版 Antigravity，重新安装或解压后再试。不要删除用户数据。"
