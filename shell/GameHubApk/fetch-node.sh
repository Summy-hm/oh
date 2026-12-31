#!/usr/bin/env bash
# =============================================================================
# 获取 nodejs-mobile Android 预编译库（与壳内 Node 版本严格对应）。
#
# 产物布局（build-native.sh / app/build.gradle 依赖）：
#   app/libnode/bin/<abi>/libnode.so
#   app/libnode/include/node/*.h
#
# 固定版本 + SHA-256 校验，避免拿到被替换的运行时。已存在时默认跳过。
# 可用环境变量：
#   NODE_MOBILE_VERSION   覆盖版本（默认 v18.20.4）
#   GAMEHUB_CACHE_DIR    压缩包缓存目录（默认 ./ .cache）
#   GAMEHUB_FORCE_FETCH=1 即使已解压也重新下载/解压
# =============================================================================
set -euo pipefail

VERSION="${NODE_MOBILE_VERSION:-v18.20.4}"
ASSET="nodejs-mobile-${VERSION}-android.zip"
URL="https://github.com/nodejs-mobile/nodejs-mobile/releases/download/${VERSION}/${ASSET}"
# 官方 release 资产 nodejs-mobile-v18.20.4-android.zip 的 SHA-256
EXPECTED_SHA256="bd7321eaa1a7602fbe0bb87302df2d79d87835cf4363fbdd17c350dbb485c2af"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST="$HERE/app/libnode"
CACHE="${GAMEHUB_CACHE_DIR:-$HERE/.cache}"
ZIP="$CACHE/$ASSET"

# nodejs-mobile 官方 android 包内提供的全部 ABI
ABIS="arm64-v8a armeabi-v7a x86_64"

missing_abi() {
  local abi
  for abi in $ABIS; do
    [ -f "$DEST/bin/$abi/libnode.so" ] || { echo "$abi"; return 0; }
  done
  return 1
}

if [ "${GAMEHUB_FORCE_FETCH:-0}" != "1" ]; then
  miss="$(missing_abi || true)"
  if [ -z "$miss" ]; then
    echo ">> 已存在全部 ABI（$ABIS），跳过下载（GAMEHUB_FORCE_FETCH=1 可强制刷新）"
    exit 0
  fi
  echo ">> 缺少 ABI：$miss，将重新下载/补全"
fi

mkdir -p "$CACHE"
if [ ! -f "$ZIP" ]; then
  echo ">> 下载 $URL"
  curl -fL --retry 3 --connect-timeout 20 -o "$ZIP" "$URL"
fi

echo ">> 校验 SHA-256"
if command -v sha256sum >/dev/null 2>&1; then
  echo "$EXPECTED_SHA256  $ZIP" | sha256sum -c -
else
  echo "$EXPECTED_SHA256  $ZIP" | shasum -a 256 -c -
fi

echo ">> 解压到 $DEST"
mkdir -p "$DEST"
python3 - "$ZIP" "$DEST" <<'PY'
import sys, zipfile
zip_path, dest = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(zip_path) as z:
    z.extractall(dest)
PY

for abi in $ABIS; do
  if [ ! -f "$DEST/bin/$abi/libnode.so" ]; then
    echo "解压后未找到 bin/$abi/libnode.so，压缩包结构可能已变化" >&2
    exit 1
  fi
done
if [ ! -d "$DEST/include/node" ]; then
  echo "警告：未找到 include/node 头文件目录，JNI 编译可能失败" >&2
fi

echo ">> 完成：$DEST"
du -sh "$DEST"
