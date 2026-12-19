#!/usr/bin/env python3
"""
Patches the hardcoded TizenTube userscript URL inside TizenTube Cobalt APK's
native library (lib/*/libchrobalt.so) so it loads a custom hosted userscript
from a CSP-whitelisted domain (cdn.jsdelivr.net), and guards Cobalt's startup
check_script so it does not trigger false-positive errors on splash.html.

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
CHECK_SCRIPT_MARKER = b"const errMsg = 'JSDelivr is not reachable"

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


def build_guarded_check_script(custom_url: str) -> bytes:
    script = (
        "if(location.protocol==='https:'){"
        "const m='JSDelivr is not reachable, YTTizen-Plus userscript will not be loaded. Check your DNS or ISP.';"
        f"fetch('{custom_url}',{{method:'HEAD'}})"
        ".then(r=>{if(!r.ok)h5vcc.tizentube.ShowAlertDialog('Error',m);})"
        ".catch(()=>{h5vcc.tizentube.ShowAlertDialog('Error',m);});"
        "}"
    )
    return script.encode("ascii")


def patch_so_bytes(data: bytes, custom_url: str) -> tuple[bytes, int, int]:
    if len(custom_url) > len(ORIG_BASE_URL):
        raise ValueError(
            f"Custom URL ({len(custom_url)} bytes) is longer than original URL "
            f"({len(ORIG_BASE_URL)} bytes). Use a shorter URL path."
        )

    buf = bytearray(data)

    # 1. Patch primary <script src="...?v="> C-string literal (null-padded)
    new_src_bytes = (custom_url + "?v=").encode("ascii").ljust(len(ORIG_SRC_BYTES), b"\x00")
    assert len(new_src_bytes) == len(ORIG_SRC_BYTES)

    src_count = 0
    pos = 0
    while True:
        idx = buf.find(ORIG_SRC_BYTES, pos)
        if idx == -1:
            break
        buf[idx : idx + len(ORIG_SRC_BYTES)] = new_src_bytes
        src_count += 1
        pos = idx + len(ORIG_SRC_BYTES)

    # 2. Optionally guard check_script so it only runs on https:// (never h5vcc-embedded://splash.html)
    guarded_js = build_guarded_check_script(custom_url)
    guard_count = 0
    pos = 0
    while True:
        idx = buf.find(CHECK_SCRIPT_MARKER, pos)
        if idx == -1:
            break
        start = idx
        while start > 0 and buf[start - 1] != 0:
            start -= 1
        end = idx
        while end < len(buf) and buf[end] != 0:
            end += 1
        slot_len = end - start
        if len(guarded_js) <= slot_len:
            buf[start:end] = guarded_js.ljust(slot_len, b"\x00")
            guard_count += 1
        pos = end

    assert len(buf) == len(data)
    return bytes(buf), src_count, guard_count


def patch_apk(input_path: str, output_path: str, custom_url: str) -> None:
    total_src = 0
    total_guard = 0
    patched_libs = []

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)

    with zipfile.ZipFile(input_path, "r") as zin, zipfile.ZipFile(output_path, "w") as zout:
        for info in zin.infolist():
            if is_signature_entry(info.filename):
                continue

            data = zin.read(info.filename)

            if info.filename.startswith("lib/") and info.filename.endswith("libchrobalt.so"):
                data, src_count, guard_count = patch_so_bytes(data, custom_url)
                total_src += src_count
                total_guard += guard_count
                patched_libs.append(f"{info.filename} (src={src_count}, guarded={guard_count})")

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
    print(f"  Total hits : src={total_src}, guarded={total_guard}")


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
