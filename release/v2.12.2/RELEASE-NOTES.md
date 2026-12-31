# GameHub v2.12.2（Android versionCode 10）

针对部分机型（已确认华为 FOA-AL00 / Android 12）“加载本地服务后退出”的修复尝试版。

上一版诊断显示：`node::Start enter` 之后没有返回、没有 `boot.log`，进程被系统层中止，标准输出末尾为：

```
FORTIFY: pthread_mutex_lock called on a destroyed mutex
```

本版做了四项改动：

1. **Node 线程 8MiB 栈**：避免部分机型默认线程栈偏小，V8/Node 深调用越界踩坏互斥锁。
2. **WebView 延迟创建**：原先 App 一启动就初始化 Chromium，再启动 Node；现在等本地端口真正就绪后才创建 WebView，避开两者引导期在同一进程叠加。
3. **native 崩溃回溯落盘**：新增 `data/native-crash.log`。若仍发生 native 中止，会记录信号与各 `.so` 内偏移，可直接定位。
4. **JS 极早标记**：`server.js` 第一行就写 `boot.log`（`js-entry top`），用于区分“Node 没执行到脚本”还是“脚本加载阶段出错”。

同时保留：安全模式重启、网页渲染进程崩溃恢复、热更损坏自动回退内置版、`node-stdio.log` / `bootstrap.log` 与一键复制诊断。

## 安装

- 文件名：`Gamehub_v2.12.2.apk`
- 大小：65,895,054 字节（约 62.8 MB）
- SHA-256：`4e0551259657119ff6cc72dd91d20d5c601de4f5504ddaec36b564aaf984758a`
- ABI：`arm64-v8a`、`armeabi-v7a`、`x86_64`
- 最低系统：Android 7.0（API 24）
- 与 v2.11.9 / v2.12.0 / v2.12.1 同一签名，可直接覆盖安装、数据保留。

## 若仍退出

请彻底划掉 App 后重开，在恢复页点“复制诊断信息”，重点回传新增的 `native-crash.log` 与 `boot.log` 开头的 `js-entry top` 是否出现。

> Windows 壳仍为 v2.11.9，首启热更到当前业务版本；EXE 暂未做代码签名，SignPath 审核通过后会更新签名包。
