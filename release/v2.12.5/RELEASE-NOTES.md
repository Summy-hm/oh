# GameHub v2.12.5（Android versionCode 13）

## 修复

v2.12.4 已确认安装（`code 12, targetSdk 27`），但真机仍退出。新诊断显示同一个系统渲染栈，并且除了 `FORTIFY destroyed mutex` 外还出现多次 `signal 11 (SIGSEGV)`：

```
libhwui 渲染线程 → libc++ recursive_mutex::lock → abort / 段错误
```

这说明是该机型（华为 FOA-AL00 / Android 12）**硬件加速渲染层的内存破坏**，降 targetSdk 只能关闭部分 FORTIFY 检查，无法修复释放后使用。

本版直接**关闭硬件加速、改用软件渲染**（`android:hardwareAccelerated="false"`），绕开有缺陷的 HWUI 渲染线程。WebView 仍可正常显示，个别复杂动画/Canvas 的流畅度可能略降，优先保证不闪退。

同时保留：精简诊断、targetSdk 27、Node 8MiB 栈、WebView 懒创建、native 回溯、安全模式与热更自愈。

## 安装

- 文件：`Gamehub_v2.12.5.apk`
- 大小：65,897,510 字节
- SHA-256：`91aa8eab2d06a56f4f118f44bd8f5f6ac1882091d7a20a143370465967de356e`
- ABI：`arm64-v8a`、`armeabi-v7a`、`x86_64`；最低 Android 7.0
- 同一签名，可覆盖安装、数据保留。

安装后诊断开头应为 `GameHub 2.12.5 (code 13, targetSdk 27)`。若仍退出，请回传精简诊断；若能进入但网页明显卡顿，告诉我，我再改成“加载页软件渲染 + 游戏页独立硬件加速”的分离方案。
