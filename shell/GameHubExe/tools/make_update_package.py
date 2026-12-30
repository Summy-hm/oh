#!/usr/bin/env python3
"""生成 GameHub 热更新包（APK/exe 共用同一协议）。

输出到 oh/mobile-update/（可直接推送到 Gitee main 分支）：
  version.json           清单：版本、包文件名、整包 SHA-256、更新说明
  gamehub-package.json   代码包：{version, files: {相对路径: base64}}

用法：
  python3 make_update_package.py --version 2.11.4 \
      --src ../payload --out ../../oh/mobile-update

以后改完 server.js / public，重新跑本脚本并推送 mobile-update 目录即可，
已安装的壳会在下次启动时自动更新，无需重新打包 APK/exe。
"""
import argparse
import base64
import hashlib
import json
import os
from datetime import datetime, timezone

FILES = [
    "server.js",
    "package.json",
    "public/index.html",
    "public/play.html",
    "public/qr.js",
]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", required=True)
    ap.add_argument("--src", default=os.path.join(os.path.dirname(__file__), "..", "payload"))
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "..", "..", "oh", "mobile-update"))
    ap.add_argument("--notes", default="")
    args = ap.parse_args()

    src = os.path.abspath(args.src)
    out = os.path.abspath(args.out)
    os.makedirs(out, exist_ok=True)

    files = {}
    for rel in FILES:
        p = os.path.join(src, rel)
        with open(p, "rb") as f:
            files[rel] = base64.b64encode(f.read()).decode("ascii")

    package = {"version": args.version, "files": files}
    pkg_path = os.path.join(out, "gamehub-package.json")
    pkg_bytes = json.dumps(package, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    with open(pkg_path, "wb") as f:
        f.write(pkg_bytes)

    sha = hashlib.sha256(pkg_bytes).hexdigest()
    manifest = {
        "version": args.version,
        "package": "gamehub-package.json",
        "sha256": sha,
        "notes": args.notes,
        "publishedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    ver_path = os.path.join(out, "version.json")
    with open(ver_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)

    print("version :", args.version)
    print("package :", pkg_path, len(pkg_bytes), "bytes")
    print("sha256  :", sha)
    print("manifest:", ver_path)


if __name__ == "__main__":
    main()
