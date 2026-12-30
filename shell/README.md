# GameHub 壳工程（Windows EXE / Android APK）

这里是 GameHub 本地版的**安装包壳源码**。两个壳都只负责启动内置 Node 服务并用 WebView/默认浏览器打开；真正的业务代码（`server.js`、`public/`）在仓库根目录，并通过 Gitee 热更新通道下发，壳本身不需要频繁重打包。

- `GameHubExe/`：Windows 单文件版。下载官方 Windows Node 运行时，用 Node SEA + `postject` 把 `payload/` 内嵌进 `Gamehub_v<版本>.exe`，用 `resedit` 写入咖啡棕图标和版本信息。**无需 wine/Visual Studio。**
- `GameHubApk/`：Android arm64 版。`nodejs-mobile` 启动 Node，原生 JNI 桥 + WebView 打开 `http://127.0.0.1:<port>`。

> 体积较大的 Node 运行时、`build/`、`work/`、`dist/`、`jniLibs/` 等均为可重建产物，不纳入 git；按下面步骤可从源码重新构建。

## 版本对应

| 项 | 当前值 |
| --- | --- |
| 壳版本 | `2.11.4`（Android `versionCode 5`） |
| 壳内置业务代码 | 同步自仓库根，发布时为 `2.11.8` |
| EXE 内置 Node | `v22.24.0`（官方 win-x64） |
| APK 内置 Node | `v18.20.4`（nodejs-mobile，由 `fetch-node.sh` 获取） |
| 热更新源 | Gitee `tot130/oh` 分支 `main` 的 `mobile-update/` |

App/EXE 启动后会优先拉取热更清单并运行 `apps/<版本>` 中的业务代码；只有无网或校验失败时才回退到壳内置副本。因此改 `server.js`/`public/` 后通常只需发热更包，不必重打壳。

## 构建 Windows EXE

依赖：Linux/macOS 或 Windows 的 bash、`curl`、`unzip`、Python 3 + Pillow、Node ≥ 20、npm。

```bash
cd shell/GameHubExe

# 把当前服务端代码放进 payload/（CI 会自动从仓库根同步；本地可手动复制）
mkdir -p payload/public
cp ../../server.js ../../package.json payload/
cp ../../public/index.html ../../public/play.html ../../public/qr.js payload/public/

# 版本号通过环境变量注入；默认值见 build-exe.sh
GAMEHUB_VERSION=2.11.4 bash build-exe.sh
# 产物：dist/Gamehub_v2.11.4.exe 与同名 .sha256
```

`build-exe.sh` 会自动下载 Node、安装 `resedit/postject`、生成图标与 SEA blob、注入 PE。

## 构建 Android APK

依赖：JDK 11、Android SDK（platform 33、build-tools 33.0.2）、NDK `25.2.9519653`、Gradle 7.6.2（仓库自带 wrapper）。仅支持 `arm64-v8a`。

```bash
export JAVA_HOME=/path/to/jdk-11
export ANDROID_HOME=/path/to/android-sdk
export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/25.2.9519653"

cd shell/GameHubApk
./fetch-node.sh     # 固定版本下载 nodejs-mobile 并校验 SHA-256，解压到 app/libnode
./build-native.sh   # 用 NDK 编译 libghbridge.so，并放入 libc++_shared.so
./build-apk.sh      # assembleDebug
# 产物：app/build/outputs/apk/debug/app-debug.apk
```

`local.properties`（本机 SDK 路径）、`app/libnode/`、`app/src/main/jniLibs/`、`app/build/` 都不入库。

## 校验与“二进制对应源码”

每次发布的安装包哈希与构建信息放在仓库的 `release/v<版本>/`：

- `SHA256SUMS.txt`：APK/EXE 的 SHA-256 与字节数；
- `BUILD-INFO.txt`：壳版本、versionCode、业务/热更版本、工具链、构建命令、签名状态与来源说明。

可用以下命令自行校验下载到的文件：

```bash
sha256sum -c SHA256SUMS.txt
```

历史 `2.11.4` 二进制构建于壳源码公开与 CI 建立之前，`BUILD-INFO.txt` 中会明确标注其来源限制；此后的版本由 CI 从对应 git tag 构建并保留公开日志/产物，逐步做到可核对。

## 代码签名现状

- **EXE：当前未做 Authenticode 签名**，Windows SmartScreen/UAC 会显示“未知发布者”。开源版本计划通过 [SignPath Foundation](https://signpath.org/) 的免费 OSS 签名（要求 OSI 协议、公开源码与受信 CI 构建）；在签名生效前，下载页会提示“更多信息 → 仍要运行”并提供哈希校验。
- **APK：当前为 debug 签名**。正式 release keystore 属于机密，不进入仓库；后续由 CI 加密 secret 管理。

## 数据与隐私

- EXE 数据默认在 exe 旁 `data/`（便携模式）或 `%LOCALAPPDATA%\GameHub\data`；
- APK 数据在 App 私有目录 `files/data`；
- 上传文件、数据库、SMTP 授权码只保存在本机数据目录，不随安装包分发，仓库中也不含任何真实密钥（仅有 `myMailbox@163.com` 之类的占位示例）。
