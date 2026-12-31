# GameHub v2.12.3（Android versionCode 11）

## 这次定位到的真因

v2.12.2 的 `native-crash.log` 显示，崩溃**不在 Node 服务**，而在系统界面渲染线程：

```
libc pthread_mutex_lock
→ /system/lib64/libc++.so  std::__1::recursive_mutex::lock()
→ /system/lib64/libhwui.so（硬件加速渲染）
→ abort
```

时间上崩溃发生在 `node::Start` 之前，屏幕还只是启动加载页。也就是说：华为 Android 12 的 HWUI 渲染层在操作一个已销毁的递归锁，而 Android 的 bionic 对 `targetSdk ≥ 28` 的应用会把这种情况直接 `abort()` 杀进程；Node 线程只是被连带结束，所以之前看不到 JS 日志和退出码。

## 修复

- **`targetSdkVersion` 从 33 降到 27**（编译 SDK 仍是 33）。在旧 target 行为下，同一个锁竞争只会返回 `EBUSY`，不再直接中止整个 App。本安装包为自分发，不受应用商店高 targetSdk 要求限制。
- 保留 v2.12.2 的全部加固：Node 8MiB 栈、WebView 端口就绪后懒创建、native 崩溃回溯、`js-entry` 启动标记，以及安全模式 / 热更自愈 / 一键诊断。

## 安装

- 文件：`Gamehub_v2.12.3.apk`
- 大小：65,895,054 字节
- SHA-256：`ebb83a3cda91703e01a97a1b0be33505f524b6eea42c926e105f57148f39630c`
- ABI：`arm64-v8a`、`armeabi-v7a`、`x86_64`；最低 Android 7.0
- 与历史版本同一签名，可覆盖安装、数据保留。

请彻底划掉后台后冷启动验证。若仍退出，请再发一次“复制诊断信息”：如果错误从 FORTIFY 变成 `signal 11 (SIGSEGV)`，下一步会对界面改用软件渲染彻底绕开 HWUI。
