#!/usr/bin/env python3
"""
Patches the hardcoded TizenTube userscript URL inside TizenTube Cobalt APK's
native library (lib/*/libchrobalt.so) so it loads a custom hosted userscript
from a CSP-whitelisted domain (cdn.jsdelivr.net).

Preserves ZIP compression methods (forcing ZIP_STORED on resources.arsc and *.so
as required by Android 11+) and strips old APK v1 signature files so the APK can
be cleanly zipaligned and re-signed with apksigner.
"""

import argparse
import os
import sys
import zipfile

ORIG_BASE_URL = "https://cdn.jsdelivr.net/npm/@foxreis/tizentube/dist/userScript.js"
ORIG_SRC_BYTES = (ORIG_BASE_URL + "?v=").encode("ascii")
ORIG_HEAD_BYTES = ("'" + ORIG_BASE_URL + "'").encode("ascii")

DEFAULT_CUSTOM_URL = "https://cdn.jsdelivr.net/gh/SpiderNax/YTTizen-Plus@main/dist/u.js"


def is_signature_entry(name: str) -> bool:
    if not name.startswith("META-INF/"):
        return False
    upper = name.upper()
    return (
        upper == "META-INF/MANIFEST.MF"
        or upper.endswith(".SF")
        or upper.endswith(".RSA")
        or upper.endswith(".DSA")
        or upper.endswith(".EC")
    )


def patch_so_bytes(data: bytes, custom_url: str) -> tuple[bytes, int, int]:
    if len(custom_url) > len(ORIG_BASE_URL):
        raise ValueError(
            f"Custom URL ({len(custom_url)} bytes) is longer than original URL "
            f"({len(ORIG_BASE_URL)} bytes). Use a shorter URL path."
        )

    new_src_bytes = (custom_url + "?v=").encode("ascii").ljust(len(ORIG_SRC_BYTES), b"\x00")
    # Pad JS string literal with spaces AFTER the closing quote so we never insert NUL inside JS source
    new_head_bytes = ("'" + custom_url + "'").encode("ascii").ljust(len(ORIG_HEAD_BYTES), b" ")

    assert len(new_src_bytes) == len(ORIG_SRC_BYTES)
    assert len(new_head_bytes) == len(ORIG_HEAD_BYTES)

    src_count = data.count(ORIG_SRC_BYTES)
    head_count = data.count(ORIG_HEAD_BYTES)

    patched = data.replace(ORIG_SRC_BYTES, new_src_bytes)
    patched = patched.replace(ORIG_HEAD_BYTES, new_head_bytes)

    assert len(patched) == len(data)
    return patched, src_count, head_count


def patch_apk(input_path: str, output_path: str, custom_url: str) -> None:
    total_src = 0
    total_head = 0
    patched_libs = []

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)

    with zipfile.ZipFile(input_path, "r") as zin, zipfile.ZipFile(output_path, "w") as zout:
        for info in zin.infolist():
            if is_signature_entry(info.filename):
                continue

            data = zin.read(info.filename)

            if info.filename.startswith("lib/") and info.filename.endswith("libchrobalt.so"):
                data, src_count, head_count = patch_so_bytes(data, custom_url)
                total_src += src_count
                total_head += head_count
                patched_libs.append(f"{info.filename} (src={src_count}, head={head_count})")

            # Android 11+ (R+) requires resources.arsc and native .so libs to be stored uncompressed
            must_store = info.filename == "resources.arsc" or info.filename.endswith(".so")
            compress_type = zipfile.ZIP_STORED if must_store else info.compress_type

            new_info = zipfile.ZipInfo(filename=info.filename, date_time=info.date_time)
            new_info.compress_type = compress_type
            new_info.external_attr = info.external_attr
            new_info.create_system = info.create_system
            zout.writestr(new_info, data, compress_type=compress_type)

    if total_src == 0:
        raise RuntimeError(
            "Failed to find TizenTube userscript URL in any libchrobalt.so! "
            "Upstream TizenTubeCobalt may have changed how it loads the userscript."
        )

    print(f"Patched {input_path} -> {output_path}")
    print(f"  Custom URL : {custom_url}")
    print(f"  Libraries  : {', '.join(patched_libs)}")
    print(f"  Total hits : src={total_src}, head={total_head}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Patch TizenTubeCobalt APK userscript URL.")
    parser.add_argument("--input", required=True, help="Path to input Cobalt APK")
    parser.add_argument("--output", required=True, help="Path to output patched (unsigned) APK")
    parser.add_argument("--url", default=DEFAULT_CUSTOM_URL, help="Custom userscript URL (<= 66 chars)")
    args = parser.parse_args()

    patch_apk(args.input, args.output, args.url)
    return 0


if __name__ == "__main__":
    sys.exit(main())
