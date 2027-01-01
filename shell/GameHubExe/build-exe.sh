#!/usr/bin/env bash
# =============================================================================
# GameHub Windows 单文件版构建脚本（在 Linux x86_64 / macOS 上交叉打包）
#
# 产物：dist/Gamehub_v<VERSION>.exe
#   - 内置官方 Windows x64 Node 运行时（无需用户安装 Node）
#   - server.js / public / package.json 以 base64 内嵌，首次运行释放到本机
#   - 咖啡棕 G 图标 + Windows 版本信息
#   - 数据默认保存在 exe 旁 data/（便携模式）或 %LOCALAPPDATA%\GameHub\data
#
# 依赖：curl、unzip、Python3 + Pillow、Node >= 20（构建机自身运行）、npm。
# 不依赖 wine / mingw；postject 直接改写 PE 资源。
# =============================================================================
set -euo pipefail

VERSION="2.13.10"
NODE_VERSION="v22.24.0"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

mkdir -p work dist payload
# payload/ 由仓库同步：server.js、package.json、public/
if [ ! -f payload/server.js ]; then
  echo "缺少 payload/server.js，请先把 GameHub 服务端与 public/ 复制到 payload/" >&2
  exit 1
fi

# 1) Windows Node 运行时 -------------------------------------------------------
if [ ! -f work/node-orig.exe ]; then
  echo "[1/5] 下载 Node ${NODE_VERSION} Windows x64..."
  curl -fL --retry 2 -sS -o work/node-win.zip \
    "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-win-x64.zip"
  (cd work && unzip -o -q node-win.zip "node-${NODE_VERSION}-win-x64/node.exe")
  cp "work/node-${NODE_VERSION}-win-x64/node.exe" work/node-orig.exe
fi

# 2) 打包依赖 -------------------------------------------------------------------
if [ ! -d work/node_modules/resedit ] || [ ! -d work/node_modules/postject ]; then
  echo "[2/5] 安装 resedit / postject..."
  (cd work && npm init -y >/dev/null 2>&1 && \
    npm i resedit postject --no-audit --no-fund)
fi

# 3) 图标 + 注入资源 + SEA 配置 --------------------------------------------------
echo "[3/5] 生成图标与预处理..."
python3 tools/make_ico.py
GAMEHUB_VERSION="$VERSION" node tools/prepare.cjs

# 4) 生成 SEA blob 并注入 -------------------------------------------------------
echo "[4/5] 生成 SEA blob..."
(
  cd work
  node --experimental-sea-config sea-config.json 2>/dev/null
  cp node-res.exe Gamehub.exe
  npx --yes postject Gamehub.exe NODE_SEA_BLOB sea-prep.blob \
    --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
)

# 5) 输出 + 校验 ---------------------------------------------------------------
echo "[5/5] 输出产物..."
cp work/Gamehub.exe "dist/Gamehub_v${VERSION}.exe"
(
  cd dist
  sha256sum "Gamehub_v${VERSION}.exe" | tee "Gamehub_v${VERSION}.exe.sha256"
  ls -lh "Gamehub_v${VERSION}.exe"
  file "Gamehub_v${VERSION}.exe"
)
echo "完成：dist/Gamehub_v${VERSION}.exe"
