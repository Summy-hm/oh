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

# 收集共享库、规范化文件名、修补 NEEDED/RUNPATH，全部在 Python 中完成，
# 避免 shell sed 对 libc++_shared.so 这类名字产生 .so.so。
python3 - "$ROOT" "$OUT" <<'PY'
import hashlib
import re
import shutil
import subprocess
import sys
from pathlib import Path

root = Path(sys.argv[1])
out = Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)

def canonical_lib_name(name: str):
    if not name.startswith('lib') or '.so' not in name:
        return None
    # libfoo.so.79 / libfoo-1.2.so.3 / libc++_shared.so -> libfoo.so
    m = re.match(r'^(lib.+?)\.so(?:\..*)?$', name)
    return (m.group(1) + '.so') if m else None

copied = {}
for f in root.rglob('usr/lib/**/*'):
    if not f.is_file():
        continue
    canon = canonical_lib_name(f.name)
    if canon is None:
        continue
    dst = out / canon
    if dst.exists():
        same = (f.stat().st_size == dst.stat().st_size and
                hashlib.sha256(f.read_bytes()).digest() ==
                hashlib.sha256(dst.read_bytes()).digest())
        if not same:
            print(f'警告：{canon} 存在不同内容，保留先复制版本：{f}', file=sys.stderr)
        continue
    shutil.copy2(f, dst)
    dst.chmod(0o644)

elfs = [p for p in out.iterdir() if p.is_file() and p.name.startswith('lib')]

def readelf_dynamic(path: Path):
    try:
        text = subprocess.check_output(
            ['readelf', '-d', str(path)], stderr=subprocess.DEVNULL, text=True)
    except subprocess.CalledProcessError:
        return [], None
    needed = re.findall(r'\(NEEDED\).*\[([^\]]+)\]', text)
    soname = re.search(r'\(SONAME\).*\[([^\]]+)\]', text)
    return needed, soname.group(1) if soname else None

name_map = {}
for p in elfs:
    needed, soname = readelf_dynamic(p)
    names = {p.name}
    if soname:
        names.add(soname)
    # 同时把 libfoo.so.79 这类版本名映射到 libfoo.so。
    m = re.match(r'^(lib.+?)\.so(?:\..*)?$', p.name)
    if m:
        names.add(m.group(1) + '.so')
    for name in names:
        name_map.setdefault(name, p.name)

for p in elfs:
    needed, _ = readelf_dynamic(p)
    for old in needed:
        new = name_map.get(old)
        if new and new != old:
            subprocess.run(['patchelf', '--replace-needed', old, new, str(p)],
                           check=False)
    # $ORIGIN 让 linker 从 APK nativeLibraryDir 解析同目录依赖。
    subprocess.run(['patchelf', '--set-rpath', '$ORIGIN', str(p)], check=False)

print(f'>> prepared {len(elfs)} ELF files in {out}')
for p in sorted(out.iterdir()):
    print(p.name, p.stat().st_size)
PY

echo ">> 完成：$OUT"
