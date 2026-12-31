# GameHub v2.12.1（Android versionCode 9）

这是一个**闪退诊断增强版**，用于定位个别机型（如华为 FOA-AL00 / Android 12）在“加载完本地服务”后进程退出的问题。

## 本次新增

- Node 的标准输出 / 错误输出会写入应用私有目录 `data/node-stdio.log`：脚本打开失败、动态库或 abort 等信息不再丢失。
- 新增 `data/bootstrap.log`，记录：
  - 代码目录与 `server.js` 的绝对路径、文件大小、是否可读；
  - `DATA_DIR`；
  - `node::Start` 进入与返回码；
  - 启动阶段 Java 异常堆栈；
  - 端口探测结果。
- 恢复页“复制诊断信息”会一并带出 `bootstrap.log` 与 `node-stdio.log`。
- 沿用 v2.12.0 的：渲染进程崩溃恢复、安全模式（清 WebView 缓存并强制内置版）、热更完整性校验与损坏自动回退。

## 安装

- 文件名：`Gamehub_v2.12.1.apk`
- 大小：65,850,018 字节（约 62.8 MB）
- SHA-256：`1f86e7566525d355fd441c509758dbaaed686092b893e181e40d8d050f22a030`
- ABI：`arm64-v8a`、`armeabi-v7a`、`x86_64`（覆盖绝大多数真机与模拟器）
- 最低系统：Android 7.0（API 24）
- 与 v2.11.9 / v2.12.0 使用同一签名证书，可直接覆盖安装，数据保留。

## 闪退时请这样反馈

1. 覆盖安装后**彻底从后台划掉 App**，再重新打开；
2. 若再次回到桌面/停止运行，重新打开 App，在恢复页点“复制诊断信息”；
3. 把复制到的文本（尤其 `bootstrap.log`、`node-stdio.log` 两段）发回。

> Windows 版壳仍为 v2.11.9，首次启动会自动热更到当前业务版本；EXE 暂未做代码签名，SmartScreen 可能提示“未知发布者”，SignPath 开源签名申请审核通过后会更新签名包。
