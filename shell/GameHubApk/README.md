# GameHub 本地版 APK

把完整 GameHub（`server.js` + `public/`）装进 Android APK：App 内用 **nodejs-mobile** 启动 Node 服务，再由内置 WebView 打开 `http://127.0.0.1:3000`。**不需要 Termux、不需要联网部署后端**；同一 WiFi 下的电脑/手机也能用浏览器访问。

- 包名：`com.tot.gamehub`
- GameHub 版本：2.11.x（随包内 `server.js`）
- ABI：仅 `arm64-v8a`（适配近年真机，如 nova 系列）
- minSdk 24 / targetSdk 33

## 首次使用

1. 安装 APK（需允许「安装未知来源应用」）。
2. 打开后等待「正在启动 GameHub 本地服务」，首次会把运行时代码释放到 App 私有目录（约几秒到十几秒）。
3. 进入页面后，**第一个注册的账号自动成为管理员**（与自建空库一致）。
4. 顶部地址条显示局域网地址，同 WiFi 设备可访问。

数据保存在 App 私有目录 `files/data`（账号、数据库、上传文件、备份）。**清除 App 数据或卸载会删除这些数据**；可在网页内用 GameHub 自带的备份/导出功能留存。

注册发信仍走你配置的邮箱 SMTP（手机当前网络需能连到对应 SMTP 服务器）。

## 已知限制

- 「代码工作台 / 在线 Git 仓库」相关功能依赖系统 `git` 二进制，APK 内未打包 git，调用这些接口会失败；其余功能（账号、游戏库、上传、收藏、通知、SMTP、备份等）只依赖 Node 内置模块，可正常运行。
- App 退到后台后，Android 可能冻结/回收进程；局域网对外访问建议保持 App 在前台或接电。
- 仅打包 arm64；x86 模拟器、32 位老机不适用（可在 `app/libnode/bin` 补对应 ABI 并扩展 `abiFilters`）。

## 工程结构

```
GameHubApk/
├── app/
│   ├── build.gradle
│   ├── CMakeLists.txt                 # 仅作记录；实际用 build-native.sh 手动编译
│   ├── libnode/
│   │   ├── include/node/             # nodejs-mobile 头文件
│   │   └── bin/arm64-v8a/libnode.so  # Node 18 运行时
│   └── src/main/
│       ├── AndroidManifest.xml
│       ├── assets/nodejs-project/    # server.js + public（随包释放）
│       ├── cpp/native-lib.cpp        # JNI：node::Start
│       ├── jniLibs/arm64-v8a/        # 编译产物 libghbridge.so + libc++_shared.so
│       └── java/com/tot/gamehub/
│           ├── NodeBridge.java       # 加载 .so、声明 native 方法
│           ├── MainActivity.java     # 释放资源/起服务/端口探测/WebView/文件上传
│           └── Util.java
├── build-native.sh                   # 用 NDK clang++ 编译 JNI 桥
└── build-apk.sh                      # 一键编译 APK
```

## 从零编译

需要 JDK 11、Android SDK（platform 33、build-tools 33.0.2）、NDK `25.2.9519653`、Gradle 7.6.2。

```bash
export ANDROID_HOME=/path/to/android-sdk
export JAVA_HOME=/path/to/jdk-11

./fetch-node.sh                  # 固定版本下载 nodejs-mobile 并校验，解压到 app/libnode
./build-native.sh                 # 生成 app/src/main/jniLibs/arm64-v8a/*.so
gradle :app:assembleDebug         # 或 ./gradlew :app:assembleDebug
# 产物：app/build/outputs/apk/debug/app-debug.apk
```

更新随包 GameHub 时，把上游 `server.js`、`public/` 同步到
`app/src/main/assets/nodejs-project/` 后重新打包即可；数据目录通过
`DATA_DIR` 环境变量指向 `files/data`，覆盖代码不会动用户数据。

## 实现说明

- `MainActivity` 在子线程调用 `NodeBridge.startNodeWithArguments(["node", server.js])`；`node::Start` 阻塞运行事件循环。
- 通过 `DATA_DIR / PORT / NODE_ENV / HOME / TMPDIR` 环境变量把数据与端口注入 `server.js`，无需改 GameHub 源码。
- WebView 开启 DOM Storage；实现 `onShowFileChooser`，否则游戏/头像上传按钮无响应。
- nodejs-mobile 单进程仅可启动一次，Node 退出后需重启 App。
