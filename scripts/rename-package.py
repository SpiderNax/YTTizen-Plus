#!/usr/bin/env python3
"""
Renames the Android package name inside a decoded AndroidManifest.xml (from `apktool d -s`)
so the patched APK gets a unique applicationId without breaking Java class resolution
or colliding with the original app's ContentProvider authorities or permissions.
"""

import argparse
import re
import sys
import xml.etree.ElementTree as ET

ANDROID_NS = "http://schemas.android.com/apk/res/android"
ET.register_namespace("android", ANDROID_NS)

COMPONENT_TAGS = {
    "application",
    "activity",
    "activity-alias",
    "service",
    "receiver",
    "provider",
}

PERMISSION_TAGS = {
    "permission",
    "uses-permission",
    "uses-permission-sdk-23",
}


def rename_manifest(manifest_path: str, new_pkg: str) -> None:
    tree = ET.parse(manifest_path)
    root = tree.getroot()

    old_pkg = root.attrib.get("package")
    if not old_pkg:
        raise RuntimeError(f"Could not find 'package' attribute in {manifest_path}")

    if old_pkg == new_pkg:
        print(f"Package name is already {new_pkg}. Nothing to rename.")
        return

    name_attr = f"{{{ANDROID_NS}}}name"
    target_attr = f"{{{ANDROID_NS}}}targetActivity"
    auth_attr = f"{{{ANDROID_NS}}}authorities"
    perm_attr = f"{{{ANDROID_NS}}}permission"

    expanded_classes = 0
    updated_authorities = 0
    updated_permissions = 0

    for elem in root.iter():
        tag = elem.tag.split("}")[-1]

        # 1. Expand relative Java class names (.Foo -> old_pkg.Foo) before changing package=
        if tag in COMPONENT_TAGS:
            for attr in (name_attr, target_attr):
                val = elem.attrib.get(attr)
                if val and val.startswith("."):
                    elem.attrib[attr] = old_pkg + val
                    expanded_classes += 1

        # 2. Rewrite ContentProvider authorities so both apps can coexist side-by-side
        val = elem.attrib.get(auth_attr)
        if val and old_pkg in val:
            new_val = val.replace(old_pkg, new_pkg)
            elem.attrib[auth_attr] = new_val
            updated_authorities += 1
            print(f"  authorities: {val} -> {new_val}")

        # 3. Rewrite custom permissions declared/used under old_pkg
        if tag in PERMISSION_TAGS:
            val = elem.attrib.get(name_attr)
            if val and val.startswith(old_pkg + "."):
                new_val = new_pkg + val[len(old_pkg):]
                elem.attrib[name_attr] = new_val
                updated_permissions += 1
                print(f"  {tag}: {val} -> {new_val}")

        # 4. Rewrite android:permission references matching old_pkg.*
        val = elem.attrib.get(perm_attr)
        if val and val.startswith(old_pkg + "."):
            new_val = new_pkg + val[len(old_pkg):]
            elem.attrib[perm_attr] = new_val
            updated_permissions += 1
            print(f"  android:permission: {val} -> {new_val}")

    # 5. Update the root package attribute
    root.attrib["package"] = new_pkg
    tree.write(manifest_path, encoding="utf-8", xml_declaration=True)

    print(f"Renamed package: {old_pkg} -> {new_pkg}")
    print(f"  Expanded relative classes : {expanded_classes}")
    print(f"  Updated authorities       : {updated_authorities}")
    print(f"  Updated permissions       : {updated_permissions}")

    # Report any remaining occurrences for visibility in CI logs
    with open(manifest_path, "r", encoding="utf-8") as f:
        remaining = [
            (i + 1, line.strip())
            for i, line in enumerate(f)
            if re.search(re.escape(old_pkg), line)
        ]
    if remaining:
        print(f"  Remaining '{old_pkg}' references (kept intentionally, e.g. Java class names):")
        for lineno, text in remaining[:20]:
            print(f"    L{lineno}: {text}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Rename APK package in decoded AndroidManifest.xml.")
    parser.add_argument("--manifest", required=True, help="Path to decoded AndroidManifest.xml")
    parser.add_argument("--new-package", required=True, help="New Android package name")
    args = parser.parse_args()

    rename_manifest(args.manifest, args.new_package)
    return 0


if __name__ == "__main__":
    sys.exit(main())
