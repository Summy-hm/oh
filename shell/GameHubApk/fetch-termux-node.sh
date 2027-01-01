#!/usr/bin/env bash
# 把 Termux 官方 aarch64 Node.js 运行时封装成 Android jniLibs 可执行文件。
#
# 背景：同一台华为真机上，nodejs-mobile 18 的 node::Start 会在原生初始化阶段退出；
# Termux 标准 Bionic Node 可正常运行同一套 server.js。此脚本在构建机下载 Termux deb，
# 将 node 改名为 libghnode.so 放入 jniLibs，并把非系统依赖统一改名/修补为 lib*.so，
# 使 Android 允许从 nativeLibraryDir 执行，再由 Java ProcessBuilder 启动独立进程。
#
# 目前只生成真机所需 arm64-v8a；不下载 npm，因为 GameHub 服务端只使用 Node 内置模块。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ABI="arm64-v8a"
REPO="${TERMUX_REPO:-https://packages-cf.termux.dev/apt/termux-main}"
WORK="$HERE/termux-runtime"
DEBS="$WORK/debs"
ROOT="$WORK/root"
OUT="$HERE/app/termux-jniLibs/$ABI"

mkdir -p "$DEBS" "$ROOT" "$OUT"

python3 - "$REPO" "$DEBS" "$ROOT" <<'PY'
import hashlib
import os
import re
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

repo = sys.argv[1].rstrip('/')
deb_dir = Path(sys.argv[2])
root_dir = Path(sys.argv[3])
arch = 'aarch64'

def fetch(url: str, dest: Path) -> None:
    if dest.exists() and dest.stat().st_size > 0:
        return
    tmp = dest.with_suffix(dest.suffix + '.tmp')
    print(f'>> download {url}', flush=True)
    req = urllib.request.Request(url, headers={'User-Agent': 'GameHub-build/1.0'})
    with urllib.request.urlopen(req, timeout=60) as r, open(tmp, 'wb') as f:
        while True:
            chunk = r.read(1024 * 256)
            if not chunk:
                break
            f.write(chunk)
    tmp.replace(dest)

index_path = deb_dir / 'Packages'
fetch(f'{repo}/dists/stable/main/binary-{arch}/Packages', index_path)

packages = {}
for block in index_path.read_text(encoding='utf-8', errors='replace').split('\n\n'):
    fields = {}
    key = None
    for line in block.splitlines():
        if not line:
            continue
        if line[0].isspace() and key:
            fields[key] += '\n' + line.strip()
        elif ':' in line:
            key, value = line.split(':', 1)
            key = key.strip()
            fields[key] = value.strip()
    name = fields.get('Package')
    if name and name not in packages:
        packages[name] = fields

def dep_names(value: str):
    if not value:
        return []
    # 去掉版本约束；备选依赖用 | 分隔，先保留整组，解析时选第一个可解析项。
    groups = []
    for item in value.split(','):
        item = item.strip()
        if not item:
            continue
        alternatives = []
        for alt in item.split('|'):
            name = re.split(r'[ \t(]', alt.strip(), 1)[0]
            if name:
                alternatives.append(name)
        if alternatives:
            groups.append(alternatives)
    return groups

wanted = []
seen = set()
queue = ['nodejs']
while queue:
    name = queue.pop(0)
    if name in seen:
        continue
    pkg = packages.get(name)
    if pkg is None:
        # 虚拟包或由系统/Termux 基础环境提供，没有独立 deb。
        print(f'>> skip virtual/unresolved dependency: {name}', flush=True)
        continue
    seen.add(name)
    wanted.append(pkg)
    for alternatives in dep_names(pkg.get('Depends', '')):
        chosen = next((n for n in alternatives if n in packages), None)
        if chosen and chosen not in seen:
            queue.append(chosen)

print('>> packages: ' + ', '.join(p['Package'] for p in wanted), flush=True)

for pkg in wanted:
    filename = pkg['Filename']
    url = f'{repo}/{filename}'
    deb = deb_dir / Path(filename).name
    fetch(url, deb)
    expected = pkg.get('SHA256')
    if expected:
        actual = hashlib.sha256(deb.read_bytes()).hexdigest()
        if actual != expected:
            raise SystemExit(f'SHA256 mismatch for {deb}: {actual} != {expected}')
    target = root_dir / pkg['Package']
    if target.exists():
        continue
    target.mkdir(parents=True, exist_ok=True)
    # deb = ar archive; data.tar.* contains the actual rootfs.
    with tempfile.TemporaryDirectory(dir=deb_dir) as td:
        import subprocess
        subprocess.run(['ar', 'x', str(deb)], cwd=td, check=True)
        data_tars = [p for p in Path(td).iterdir() if p.name.startswith('data.tar')]
        if not data_tars:
            raise SystemExit(f'no data.tar in {deb}')
        with tarfile.open(data_tars[0], 'r:*') as tf:
            tf.extractall(target)
PY

NODE_SRC="$(find "$ROOT/nodejs" -type f -path '*/usr/bin/node' | head -1)"
if [[ -z "$NODE_SRC" ]]; then
  echo "未在 nodejs deb 中找到 usr/bin/node" >&2
  exit 1
fi

# 清空生成目录，避免旧版本依赖残留。
rm -rf "$OUT"
mkdir -p "$OUT"

# Node 可执行文件必须以 lib*.so 命名，AGP 才会放进 nativeLibraryDir 并允许执行。
cp -L "$NODE_SRC" "$OUT/libghnode.so"

chmod 755 "$OUT/libghnode.so"

# 关键：不能把 libcrypto.so.4 / libicuuc.so.79 改成无版本号的 libcrypto.so。
# ELF 的 DT_NEEDED 与 .gnu.version_r 会按原始 SONAME/版本文件名匹配；patchelf 只改
# NEEDED 字符串会在华为 linker 上报 “cannot find libcrypto.so from verneed”。
# 因此实体库以 AGP 一定会打包的 libgh_*.so 名称放入 jniLibs，同时生成清单；
# App 首次启动时在可写目录创建“原始 SONAME -> nativeLibraryDir 实体库”的符号链接，
# 再通过 LD_LIBRARY_PATH 指向该链接目录。
ASSETS="$HERE/app/src/main/assets"
mkdir -p "$ASSETS"
python3 - "$ROOT" "$OUT" "$ASSETS/termux-runtime.properties" <<'PY'
import hashlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

root = Path(sys.argv[1])
out = Path(sys.argv[2])
manifest_path = Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)

for old in out.glob('*'):
    if old.is_file() or old.is_symlink():
        old.unlink()

node_srcs = list(root.glob('*/data/data/com.termux/files/usr/bin/node'))
if not node_srcs:
    raise SystemExit('node binary not found in extracted Termux root')
shutil.copy2(node_srcs[0], out / 'libghnode.so')
(out / 'libghnode.so').chmod(0o755)

def soname_of(path: Path):
    try:
        text = subprocess.check_output(
            ['readelf', '-d', str(path)], stderr=subprocess.DEVNULL, text=True)
    except subprocess.CalledProcessError:
        return None
    m = re.search(r'\(SONAME\).*\[([^\]]+)\]', text)
    return m.group(1) if m else None

def packaged_name(key: str):
    safe = re.sub(r'[^A-Za-z0-9_]', '_', key)
    return f'libgh_{safe}.so'

# content hash -> APK 内实体文件名；同一 inode 的多个符号链接只复制一次。
content_to_packaged = {}
# 原始文件名/SONAME -> APK 内实体文件名。
manifest = {}

lib_dirs = list(root.glob('*/data/data/com.termux/files/usr/lib'))
for lib_dir in lib_dirs:
    for entry in lib_dir.iterdir():
        if not entry.name.startswith('lib') or '.so' not in entry.name:
            continue
        if not entry.exists() or not entry.is_file():
            continue
        data = entry.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        packaged = content_to_packaged.get(digest)
        if packaged is None:
            soname = soname_of(entry) or entry.name
            packaged = packaged_name(soname)
            # 不同主版本可能被清洗成同名时，用内容短哈希消歧。
            if (out / packaged).exists():
                existing = hashlib.sha256((out / packaged).read_bytes()).hexdigest()
                if existing != digest:
                    packaged = packaged_name(soname + '_' + digest[:8])
            shutil.copy2(entry, out / packaged)
            (out / packaged).chmod(0o644)
            content_to_packaged[digest] = packaged
            print(f'>> package {entry.name} ({len(data)} bytes) as {packaged}')

        manifest[entry.name] = packaged
        soname = soname_of(entry)
        if soname:
            manifest[soname] = packaged

# Node 自身也允许通过原始名/固定名映射，虽然 Java 直接执行 libghnode.so。
manifest['node'] = 'libghnode.so'

lines = [
    '# Auto-generated by fetch-termux-node.sh. Do not edit by hand.',
    '# original Termux SONAME/file name -> packaged file in nativeLibraryDir.',
]
for key in sorted(manifest):
    lines.append(f'{key}={manifest[key]}')
manifest_path.write_text('\n'.join(lines) + '\n', encoding='utf-8')

# Termux 的 libcrypto 默认会读 /data/data/com.termux/.../openssl.cnf；App 无权访问。
# 运行时用 OPENSSL_CONF=/dev/null 绕开，同时携带 CA 根证书供 SMTP/HTTPS 校验。
ca_candidates = list(root.glob('*/data/data/com.termux/files/usr/etc/tls/cert.pem'))
if ca_candidates and ca_candidates[0].is_file():
    ca_dst = manifest_path.parent / 'termux-ca-cert.pem'
    shutil.copy2(ca_candidates[0], ca_dst)
    print(f'>> packaged CA bundle {ca_candidates[0]} -> {ca_dst}')
else:
    print('警告：未找到 Termux cert.pem，HTTPS/SMTP 证书校验可能使用 Node 内置 CA', file=sys.stderr)

print(f'>> prepared {len(content_to_packaged)} unique ELF files in {out}')
print(f'>> manifest {manifest_path} ({len(manifest)} names)')
PY

echo ">> 完成：$OUT"
