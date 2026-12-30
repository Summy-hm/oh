#!/usr/bin/env bash
# 手动编译 JNI 桥 libghbridge.so（绕开 Android Studio/CMake）。
# 依赖：NDK r25+，以及 app/libnode 下的 nodejs-mobile 头文件与 arm64 库。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
NDK="${ANDROID_NDK_HOME:-${ANDROID_HOME:-$HOME/android-sdk}/ndk/25.2.9519653}"
TOOLCHAIN="$NDK/toolchains/llvm/prebuilt/linux-x86_64"
CXX="$TOOLCHAIN/bin/aarch64-linux-android24-clang++"
ABI="arm64-v8a"
OUT="$HERE/app/src/main/jniLibs/$ABI"
NODE_LIB="$HERE/app/libnode/bin/$ABI/libnode.so"
CXXSTL="$(find "$NDK" -name libc++_shared.so \
  \( -path '*aarch64-linux-android*' -o -path "*/$ABI/*" \) 2>/dev/null | head -1)"

if [ -z "$CXXSTL" ] || [ ! -f "$CXXSTL" ]; then
  echo "找不到 arm64 的 libc++_shared.so（NDK: $NDK）" >&2
  exit 1
fi

if [ ! -x "$CXX" ]; then
  echo "找不到编译器: $CXX" >&2
  echo "请安装 NDK 25.2.9519653，或设置 ANDROID_NDK_HOME。" >&2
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

echo ">> 完成：$OUT"
ls -lh "$OUT"
