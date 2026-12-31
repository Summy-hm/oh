#!/usr/bin/env python3
"""
为 GameHub 壳安装包生成发布校验文件：

  SHA256SUMS.txt  —— 标准 sha256sum 格式，可用 `sha256sum -c` 校验
  BUILD-INFO.txt  —— 版本、体积、哈希、源码 commit、工具链、签名状态与来源说明

只读取二进制计算哈希，不会把 APK/EXE 复制进仓库。

示例：
  python3 tools/make_release_manifest.py \
    --version 2.11.4 \
    --apk ../Gamehub_v2.11.4.apk \
    --exe ../GameHubExe/dist/Gamehub_v2.11.4.exe \
    --update-version 2.11.8 \
    --historical \
    --out-dir release/v2.11.4
"""
from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import os
import subprocess
import sys


def sha256_file(path: str, buf_size: int = 1024 * 1024) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(buf_size), b""):
            h.update(chunk)
    return h.hexdigest()


def git_commit(repo_dir: str) -> str:
    try:
        out = subprocess.check_output(
            ["git", "-C", repo_dir, "rev-parse", "HEAD"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=10,
        )
        return out.strip()
    except Exception:
        return ""


def main() -> int:
    ap = argparse.ArgumentParser(description="生成 GameHub 发布校验清单")
    ap.add_argument("--version", required=True, help="壳版本，例如 2.11.4")
    ap.add_argument("--apk", help="APK 文件路径")
    ap.add_argument("--exe", help="EXE 文件路径")
    ap.add_argument("--update-version", default="", help="当前热更业务版本，例如 2.11.8")
    ap.add_argument("--android-version-code", default="6")
    ap.add_argument("--exe-node", default="v22.24.0 (官方 win-x64)")
    ap.add_argument("--apk-node", default="v18.20.4 (nodejs-mobile)")
    ap.add_argument("--commit", default="", help="源码快照 commit；默认取仓库 HEAD")
    ap.add_argument("--built-at", default="", help="二进制构建时间(可选, ISO8601)；默认不臆造")
    ap.add_argument("--historical", action="store_true",
                    help="标注为壳源码公开/CI 建立前的历史构建")
    ap.add_argument("--signing-exe", default="unsigned (Authenticode; SignPath OSS 申请中)")
    ap.add_argument("--signing-apk", default="debug-signed (release keystore 不入库)")
    ap.add_argument("--note", default="")
    ap.add_argument("--out-dir", required=True)
    args = ap.parse_args()

    artifacts = []
    for kind, path in (("apk", args.apk), ("exe", args.exe)):
        if not path:
            continue
        if not os.path.isfile(path):
            print(f"[警告] 找不到 {kind}: {path}", file=sys.stderr)
            continue
        artifacts.append({
            "kind": kind,
            "path": os.path.abspath(path),
            "name": os.path.basename(path),
            "size": os.path.getsize(path),
            "sha256": sha256_file(path),
        })

    if not artifacts:
        print("没有可处理的 APK/EXE 文件", file=sys.stderr)
        return 2

    os.makedirs(args.out_dir, exist_ok=True)

    # ---- SHA256SUMS.txt ----
    sums_path = os.path.join(args.out_dir, "SHA256SUMS.txt")
    with open(sums_path, "w", encoding="utf-8", newline="\n") as f:
        for a in artifacts:
            f.write(f"{a['sha256']}  {a['name']}\n")

    # ---- BUILD-INFO.txt ----
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    commit = args.commit or git_commit(repo_root) or "(unknown)"
    now = _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    lines = []
    lines.append("GameHub release build info")
    lines.append("=" * 28)
    lines.append(f"shellVersion: {args.version}")
    if args.android_version_code:
        lines.append(f"androidVersionCode: {args.android_version_code}")
    if args.update_version:
        lines.append(f"hotUpdateChannelVersion: {args.update_version}")
    lines.append(f"manifestGeneratedAt: {now}")
    if args.built_at:
        lines.append(f"artifactBuiltAt: {args.built_at}")
    lines.append(f"sourceSnapshotCommit: {commit}")
    lines.append("sourceRepository: https://gitee.com/tot130/oh (shell/ 为壳源码)")
    lines.append("")
    lines.append("artifacts:")
    for a in artifacts:
        lines.append(f"  - kind: {a['kind']}")
        lines.append(f"    file: {a['name']}")
        lines.append(f"    bytes: {a['size']}")
        lines.append(f"    sha256: {a['sha256']}")
    lines.append("")
    lines.append("toolchain:")
    lines.append(f"  exeNode: {args.exe_node}")
    lines.append("  exePackaging: Node SEA + postject + resedit (build-exe.sh)")
    lines.append(f"  apkNode: {args.apk_node}")
    lines.append("  apkBuild: JDK 11, Android SDK 33, NDK 25.2.9519653, Gradle 7.6.2, arm64-v8a/armeabi-v7a/x86_64")
    lines.append("")
    lines.append("signing:")
    lines.append(f"  exe: {args.signing_exe}")
    lines.append(f"  apk: {args.signing_apk}")
    lines.append("")
    if args.historical:
        lines.append("provenanceNote: |")
        lines.append("  该二进制构建于壳源码公开与 CI 自动构建建立之前，无法逐字节绑定到")
        lines.append("  某个 git commit；上方哈希仅用于证明下载文件完整且与发布时一致。")
        lines.append("  后续版本将由 CI 从对应 tag 构建，并保留公开构建日志与产物来源。")
        lines.append("")
    if args.note:
        lines.append("notes: |")
        for row in args.note.splitlines():
            lines.append(f"  {row}")
        lines.append("")

    info_path = os.path.join(args.out_dir, "BUILD-INFO.txt")
    with open(info_path, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines))

    print(f"[OK] {sums_path}")
    print(f"[OK] {info_path}")
    for a in artifacts:
        print(f"  {a['name']}  {a['size']} bytes  {a['sha256']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
