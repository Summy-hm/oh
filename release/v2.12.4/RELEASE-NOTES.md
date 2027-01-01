# GameHub v2.12.4（Android versionCode 12）

## 本次更新

- **诊断信息大幅压缩**：修复“复制诊断信息”太长、超出输入/复制上限的问题。
  - Java / 热更 / 启动日志只保留最后 10～16 行；
  - `node-stdio` 自动过滤 WebView 初始化噪音，只留关键错误；
  - `native-crash` 对 HWUI 递归产生的重复帧按“库 + 偏移”去重并标注 `×N`；
  - 总长度封顶约 8000 字符。
- 诊断开头新增 **targetSdk** 显示，方便确认装的是哪个原生壳。
- 沿用 v2.12.3 的兼容修复：`targetSdkVersion = 27`，规避部分华为机型系统渲染层（HWUI）锁竞争被 bionic 直接中止的闪退。

## 重要：必须安装 APK，不能只靠热更

`targetSdk` 和诊断压缩都是**原生壳改动**，应用内热更只更新网页/JS，不会改变它们。
安装后再复制诊断，开头应显示：

```
GameHub 2.12.4 (code 12, targetSdk 27)
```

如果仍显示 `code 10/11`，说明新 APK 还没装上。

## 安装

- 文件：`Gamehub_v2.12.4.apk`
- 大小：65,897,490 字节
- SHA-256：`5448b372b85d13631dc4cfd477cb2ff53ab342512a6638abc9848da0e6f75368`
- ABI：`arm64-v8a`、`armeabi-v7a`、`x86_64`；最低 Android 7.0
- 与历史版本同一签名，可覆盖安装、数据保留。

若 code12 仍退出，请回传压缩后的诊断；若错误为 `signal 11 (SIGSEGV)`，下一步对界面启用软件渲染绕开 HWUI。
