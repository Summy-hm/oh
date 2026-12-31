#!/usr/bin/env bash
# 手动编译 JNI 桥 libghbridge.so（绕开 Android Studio/CMake）。
# 依赖：NDK r25+，以及 app/libnode 下的 nodejs-mobile 头文件与各 ABI 库。
#
# 默认编译真机/模拟器常用的三个 ABI：
#   arm64-v8a      现代 64 位 ARM 手机（主流）
#   armeabi-v7a    老 32 位 ARM 手机
#   x86_64         x86_64 模拟器 / Chromebook / 部分平板
# 可用 GH_ABIS="arm64-v8a" 只编译指定架构（空格分隔）。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
NDK="${ANDROID_NDK_HOME:-${ANDROID_HOME:-$HOME/android-sdk}/ndk/25.2.9519653}"
TOOLCHAIN="$NDK/toolchains/llvm/prebuilt/linux-x86_64"
API=24

# ABI -> NDK 编译器目标前缀（再加 API 级别与 -clang++）
cc_prefix() {
  case "$1" in
    arm64-v8a)    echo "aarch64-linux-android${API}" ;;
    armeabi-v7a)  echo "armv7a-linux-androideabi${API}" ;;
    x86_64)       echo "x86_64-linux-android${API}" ;;
    x86)          echo "i686-linux-android${API}" ;;
    *) echo "不支持的 ABI: $1" >&2; return 1 ;;
  esac
}

# ABI -> sysroot/usr/lib 下的运行时库目录名（与编译器前缀不完全相同）
lib_triple_of() {
  case "$1" in
    arm64-v8a)    echo "aarch64-linux-android" ;;
    armeabi-v7a)  echo "arm-linux-androideabi" ;;
    x86_64)       echo "x86_64-linux-android" ;;
    x86)          echo "i686-linux-android" ;;
    *) echo "$1" ;;
  esac
}

# NDK r23+ 的 libc++_shared.so 位于 sysroot/usr/lib/<triple>/；旧布局再全盘搜索。
find_cxxstl() {
  local abi="$1" triple direct
  triple="$(lib_triple_of "$abi")"
  direct="$TOOLCHAIN/sysroot/usr/lib/$triple/libc++_shared.so"
  if [ -f "$direct" ]; then
    echo "$direct"
    return 0
  fi
  find "$NDK" -name libc++_shared.so \( -path "*/$triple/*" -o -path "*/$abi/*" \) 2>/dev/null | head -1
}

ABIS="${GH_ABIS:-arm64-v8a armeabi-v7a x86_64}"

if [ ! -d "$TOOLCHAIN/bin" ]; then
  echo "找不到 NDK 工具链: $TOOLCHAIN" >&2
  echo "请安装 NDK 25.2.9519653，或设置 ANDROID_NDK_HOME。" >&2
  exit 1
fi

for ABI in $ABIS; do
  PREFIX="$(cc_prefix "$ABI")"
  CXX="$TOOLCHAIN/bin/${PREFIX}-clang++"
  OUT="$HERE/app/src/main/jniLibs/$ABI"
  NODE_LIB="$HERE/app/libnode/bin/$ABI/libnode.so"
  CXXSTL="$(find_cxxstl "$ABI")"

  echo "==================== $ABI ($PREFIX) ===================="
  if [ ! -x "$CXX" ]; then
    echo "找不到编译器: $CXX" >&2
    exit 1
  fi
  if [ ! -f "$NODE_LIB" ]; then
    echo "找不到 $ABI 的 libnode.so: $NODE_LIB" >&2
    echo "请先运行 fetch-node.sh 下载并解压 nodejs-mobile。" >&2
    exit 1
  fi
  if [ -z "$CXXSTL" ] || [ ! -f "$CXXSTL" ]; then
    echo "找不到 $ABI 的 libc++_shared.so（NDK: $NDK）" >&2
    exit 1
  fi

  mkdir -p "$OUT"

  echo ">> 编译 libghbridge.so"
  "$CXX" -shared -fPIC -std=c++17 -O2 \
    -I"$HERE/app/libnode/include/node" \
    "$HERE/app/src/main/cpp/native-lib.cpp" \
    -L"$HERE/app/libnode/bin/$ABI" \
    -lnode \
    -Wl,-soname,libghbridge.so \
    -o "$OUT/libghbridge.so"

  echo ">> 复制 libc++_shared.so"
  cp "$CXXSTL" "$OUT/libc++_shared.so"

  ls -lh "$OUT"/libghbridge.so "$OUT"/libc++_shared.so
done

echo ">> 全部 ABI 编译完成: $ABIS"
