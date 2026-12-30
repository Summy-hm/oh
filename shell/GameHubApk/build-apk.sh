#!/usr/bin/env bash
# 一键：编译 JNI 桥 -> 编译 Debug APK
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"

# 按需修改为本机路径
export JAVA_HOME="${JAVA_HOME:-$HOME/jdk-11.0.2}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/android-sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$ANDROID_HOME/ndk/25.2.9519653}"

echo ">> [1/2] 编译 native 桥"
bash "$HERE/build-native.sh"

echo ">> [2/2] 编译 APK"
if [ -x "$HERE/gradlew" ]; then
  "$HERE/gradlew" -p "$HERE" :app:assembleDebug
else
  gradle -p "$HERE" :app:assembleDebug
fi

APK="$HERE/app/build/outputs/apk/debug/app-debug.apk"
echo ">> 完成：$APK"
ls -lh "$APK"
